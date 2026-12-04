#import <XCTest/XCTest.h>
#import <HealthKit/HealthKit.h>
#import <React/RCTBridgeModule.h>
#import <objc/runtime.h>
#import <math.h>
#import "RCTAppleHealthKit.h"

// These declarations expose the real compiled category; no implementation copy.
@interface RCTAppleHealthKit (NativeMutationTestDeclarations)
- (void)requestAuthorization:(NSDictionary *)scopes
                            :(RCTPromiseResolveBlock)resolve
                            :(RCTPromiseRejectBlock)reject;
- (void)saveStateOfMind:(NSDictionary *)sample
                       :(RCTPromiseResolveBlock)resolve
                       :(RCTPromiseRejectBlock)reject;
- (void)getAuthorizationStatus:(NSDictionary *)scopes
                               :(RCTPromiseResolveBlock)resolve
                               :(RCTPromiseRejectBlock)reject;
@end

static NSUInteger requestCount;
static NSSet *observedShareTypes;
static NSSet *observedReadTypes;
static BOOL controlledAvailability;
static HKAuthorizationStatus controlledStatus;
static NSError *authorizationError;
static NSError *saveError;
static HKObject *observedSavedObject;
static HKObjectType *observedStatusType;
static NSUInteger availabilityCount, statusCount, saveCount;
static void ObserveRequest(id store, SEL selector, NSSet *share, NSSet *read,
                           void (^completion)(BOOL, NSError *));

// Only the operating-system message boundary is controlled. The bridge,
// promise callbacks, HealthKit types and saved sample construction stay real.
static BOOL ControlledAvailability(id storeClass, SEL selector) {
  (void)storeClass; (void)selector;
  availabilityCount++;
  return controlledAvailability;
}
static HKAuthorizationStatus ControlledStatus(id store, SEL selector, HKObjectType *type) {
  (void)store; (void)selector;
  statusCount++; observedStatusType = type;
  return controlledStatus;
}
static void CompleteRequest(id store, SEL selector, NSSet *share, NSSet *read,
                            void (^completion)(BOOL, NSError *)) {
  ObserveRequest(store, selector, share, read, completion);
  completion(authorizationError == nil, authorizationError);
}
static void CompleteSave(id store, SEL selector, HKObject *object,
                         void (^completion)(BOOL, NSError *)) {
  (void)store; (void)selector;
  saveCount++; observedSavedObject = object;
  completion(saveError == nil, saveError);
}

// Native message-boundary spy: do not display authorization UI or grant access.
static void ObserveRequest(id store, SEL selector, NSSet *share, NSSet *read,
                           void (^completion)(BOOL, NSError *)) {
  (void)store; (void)selector; (void)completion;
  requestCount += 1;
  observedShareTypes = [share copy];
  observedReadTypes = [read copy];
}

// Deny writes while testing invalid input so the test cannot change health data.
static HKAuthorizationStatus DenyWrites(id store, SEL selector, HKObjectType *type) {
  (void)store; (void)selector; (void)type;
  return HKAuthorizationStatusSharingDenied;
}

@interface NativeHealthBridgeTests : XCTestCase
@end

@implementation NativeHealthBridgeTests

- (void)testNativeAuthorizationPassesOnlyShareTypeAndNoReadTypes {
  if (@available(iOS 18.0, *)) {
    if (![HKHealthStore isHealthDataAvailable]) {
      XCTSkip(@"Actual HealthKit availability is required; it is not overridden.");
      return;
    }
    SEL selector = @selector(requestAuthorizationToShareTypes:readTypes:completion:);
    Method method = class_getInstanceMethod([HKHealthStore class], selector);
    XCTAssertNotEqual(method, NULL);
    if (method == NULL) return;
    requestCount = 0; observedShareTypes = nil; observedReadTypes = nil;
    IMP original = method_setImplementation(method, (IMP)ObserveRequest);
    @try {
      RCTAppleHealthKit *bridge = [RCTAppleHealthKit new];
      [bridge requestAuthorization:@{}
                                  :^(__unused id value) { XCTFail(@"Spy does not complete authorization."); }
                                  :^(__unused NSString *code, __unused NSString *message,
                                     __unused NSError *error) { XCTFail(@"Request must reach native boundary."); }];
      XCTAssertEqual(requestCount, 1u);
      XCTAssertEqualObjects(observedShareTypes, [NSSet setWithObject:[HKObjectType stateOfMindType]]);
      XCTAssertNil(observedReadTypes, @"Write-only bridge must pass nil read types.");
    } @finally {
      method_setImplementation(method, original);
      observedShareTypes = nil; observedReadTypes = nil; requestCount = 0;
    }
  } else {
    XCTSkip(@"Requires a real iOS18-or-later native runtime.");
  }
}

- (void)testNativeValenceRejectsBothFiniteOutOfRangeValuesBeforeHealthAccess {
  // Denial is a declared native boundary seam, solely preventing any mutated
  // path from saving data. UIKit/HealthKit classes and bridge remain real.
  Method method = class_getInstanceMethod([HKHealthStore class],
                                         @selector(authorizationStatusForType:));
  XCTAssertNotEqual(method, NULL);
  if (method == NULL) return;
  IMP original = method_setImplementation(method, (IMP)DenyWrites);
  @try {
    for (NSNumber *valence in @[@(-2.0), @(2.0)]) {
      __block NSString *rejectionCode = nil;
      __block NSUInteger rejected = 0, resolved = 0;
      RCTAppleHealthKit *bridge = [RCTAppleHealthKit new];
      [bridge saveStateOfMind:@{ @"kind": @"neutral", @"valence": valence, @"date": @"2026-10-19" }
                             :^(__unused id value) { resolved += 1; }
                             :^(NSString *code, __unused NSString *message, __unused NSError *error) {
                               rejected += 1; rejectionCode = [code copy];
                             }];
      XCTAssertEqual(rejected, 1u);
      XCTAssertEqual(resolved, 0u);
      XCTAssertEqualObjects(rejectionCode, @"E_ARGUMENT");
    }
  } @finally {
    method_setImplementation(method, original);
  }
}

- (void)assertLocalDay:(NSString *)day inZone:(NSString *)zone valid:(BOOL)valid
               bridge:(RCTAppleHealthKit *)bridge {
  NSTimeZone *timeZone = [NSTimeZone timeZoneWithName:zone];
  XCTAssertNotNil(timeZone);
  if (timeZone == nil) return;
  [NSTimeZone setDefaultTimeZone:timeZone];

  __block NSUInteger callbacks = 0;
  __block id resolvedValue = nil;
  __block NSString *errorCode = nil;
  [bridge saveStateOfMind:@{ @"kind": @"neutral", @"valence": @0, @"date": day }
                         :^(id value) { callbacks++; resolvedValue = value; }
                         :^(NSString *code, __unused NSString *message, __unused NSError *error) {
                           callbacks++; errorCode = [code copy];
                         }];
  XCTAssertEqual(callbacks, 1u, @"%@ in %@", day, zone);
  if (!valid) {
    XCTAssertEqualObjects(errorCode, @"E_ARGUMENT", @"%@ in %@", day, zone);
    XCTAssertNil(resolvedValue);
    return;
  }
  if (@available(iOS 18.0, *)) {
    if ([HKHealthStore isHealthDataAvailable]) {
      XCTAssertNil(errorCode, @"%@ in %@", day, zone);
      XCTAssertEqualObjects(resolvedValue, @NO, @"The write-denial seam must receive %@", day);
      return;
    }
  }
  XCTAssertEqualObjects(errorCode, @"E_UNAVAILABLE", @"%@ in %@", day, zone);
  XCTAssertNil(resolvedValue);
}

- (void)testStateOfMindValidatesLocalDaysAcrossMidnightTransitions {
  Method method = class_getInstanceMethod([HKHealthStore class], @selector(authorizationStatusForType:));
  XCTAssertNotEqual(method, NULL);
  if (method == NULL) return;
  NSTimeZone *previousZone = [NSTimeZone defaultTimeZone];
  IMP original = method_setImplementation(method, (IMP)DenyWrites);
  @try {
    RCTAppleHealthKit *bridge = [RCTAppleHealthKit new];
    [self assertLocalDay:@"2026-03-08" inZone:@"America/Havana" valid:YES bridge:bridge];
    [self assertLocalDay:@"2026-03-09" inZone:@"America/Havana" valid:YES bridge:bridge];
    [self assertLocalDay:@"2024-02-29" inZone:@"UTC" valid:YES bridge:bridge];
    [self assertLocalDay:@"2026-02-29" inZone:@"UTC" valid:NO bridge:bridge];
    [self assertLocalDay:@"2011-12-30" inZone:@"Pacific/Apia" valid:NO bridge:bridge];
  } @finally {
    [NSTimeZone setDefaultTimeZone:previousZone];
    method_setImplementation(method, original);
  }
}

- (void)withControlledHealthStore:(BOOL)available status:(HKAuthorizationStatus)status
                            run:(void (^)(RCTAppleHealthKit *bridge))run {
  Method methods[] = {
    class_getClassMethod([HKHealthStore class], @selector(isHealthDataAvailable)),
    class_getInstanceMethod([HKHealthStore class], @selector(authorizationStatusForType:)),
    class_getInstanceMethod([HKHealthStore class], @selector(requestAuthorizationToShareTypes:readTypes:completion:)),
    class_getInstanceMethod([HKHealthStore class], @selector(saveObject:withCompletion:)),
  };
  IMP replacements[] = {(IMP)ControlledAvailability, (IMP)ControlledStatus, (IMP)CompleteRequest, (IMP)CompleteSave};
  IMP originals[4];
  for (NSUInteger index = 0; index < 4; index++) {
    XCTAssertNotEqual(methods[index], NULL);
    if (methods[index] == NULL) return;
    originals[index] = method_getImplementation(methods[index]);
  }
  NSTimeZone *previousZone = [NSTimeZone defaultTimeZone];
  [NSTimeZone setDefaultTimeZone:[NSTimeZone timeZoneForSecondsFromGMT:0]];
  controlledAvailability = available; controlledStatus = status;
  authorizationError = nil; saveError = nil;
  observedSavedObject = nil; observedStatusType = nil;
  observedShareTypes = nil; observedReadTypes = nil;
  availabilityCount = 0; statusCount = 0; saveCount = 0; requestCount = 0;
  for (NSUInteger index = 0; index < 4; index++) method_setImplementation(methods[index], replacements[index]);
  @try { run([RCTAppleHealthKit new]); }
  @finally {
    for (NSUInteger index = 0; index < 4; index++) method_setImplementation(methods[index], originals[index]);
    [NSTimeZone setDefaultTimeZone:previousZone];
    authorizationError = nil; saveError = nil; observedSavedObject = nil; observedStatusType = nil;
    observedShareTypes = nil; observedReadTypes = nil;
  }
}

- (void)testInvalidSamplesRejectOnceBeforeAnyHealthKitAccess {
  NSMutableArray *samples = [NSMutableArray arrayWithArray:@[(id)[NSNull null], @"not a sample", @{},
    @{ @"kind": @"other", @"valence": @0, @"date": @"2026-01-07" },
    @{ @"kind": @0, @"valence": @0, @"date": @"2026-01-07" }]];
  for (id value in @[[NSNull null], @"0", @(-1.01), @(1.01), @(NAN), @(INFINITY), @(-INFINITY)])
    [samples addObject:@{ @"kind": @"neutral", @"valence": value, @"date": @"2026-01-07" }];
  for (id value in @[[NSNull null], @20260107, @"", @"2026-02-30", @"2026-1-07", @"2026-01-07suffix"])
    [samples addObject:@{ @"kind": @"neutral", @"valence": @0, @"date": value }];
  [self withControlledHealthStore:YES status:HKAuthorizationStatusSharingAuthorized run:^(RCTAppleHealthKit *bridge) {
    for (id sample in samples) {
      __block NSUInteger resolved = 0, rejected = 0;
      XCTAssertNoThrow([bridge saveStateOfMind:sample :^(__unused id value) { resolved++; }
                            :^(NSString *code, NSString *message, NSError *error) {
        rejected++; XCTAssertEqualObjects(code, @"E_ARGUMENT");
        XCTAssertGreaterThan(message.length, 0u); XCTAssertNil(error);
      }]);
      XCTAssertEqual(resolved, 0u); XCTAssertEqual(rejected, 1u);
      XCTAssertEqual(availabilityCount, 0u); XCTAssertEqual(statusCount, 0u); XCTAssertEqual(saveCount, 0u);
    }
  }];
}

- (void)testAuthorizationResultUsesShareStatusAndPreservesNativeError {
  if (@available(iOS 18.0, *)) {
    for (NSNumber *status in @[@(HKAuthorizationStatusSharingDenied), @(HKAuthorizationStatusSharingAuthorized)]) {
      [self withControlledHealthStore:YES status:status.integerValue run:^(RCTAppleHealthKit *bridge) {
        __block NSUInteger callbacks = 0;
        [bridge requestAuthorization:@{ @"ignoredScope": @"cannot widen access" }
                                    :^(id value) { callbacks++; XCTAssertEqualObjects(value, @(controlledStatus != HKAuthorizationStatusSharingDenied)); }
                                    :^(__unused NSString *code, __unused NSString *message, __unused NSError *error) { XCTFail(@"A completed request must resolve."); }];
        XCTAssertEqual(callbacks, 1u); XCTAssertEqual(requestCount, 1u); XCTAssertEqual(statusCount, 1u);
        XCTAssertEqualObjects(observedShareTypes, [NSSet setWithObject:[HKObjectType stateOfMindType]]);
        XCTAssertNil(observedReadTypes); XCTAssertEqualObjects(observedStatusType, [HKObjectType stateOfMindType]);
        authorizationError = [NSError errorWithDomain:@"SyntheticHealthStore" code:12 userInfo:@{NSLocalizedDescriptionKey: @"Synthetic authorization failure"}];
        callbacks = 0; statusCount = 0;
        [bridge requestAuthorization:@{} :^(__unused id value) { XCTFail(@"A native error must reject."); }
                                    :^(NSString *code, NSString *message, NSError *error) {
          callbacks++; XCTAssertEqualObjects(code, @"E_AUTHORIZATION");
          XCTAssertEqualObjects(message, @"Synthetic authorization failure"); XCTAssertEqual(error, authorizationError);
        }];
        XCTAssertEqual(callbacks, 1u); XCTAssertEqual(statusCount, 0u); XCTAssertEqual(saveCount, 0u);
      }];
    }
  } else { XCTSkip(@"State of Mind is unavailable before iOS 18."); }
}

- (void)testAuthorizationStatusReturnsTheStateOfMindStatusShape {
  if (@available(iOS 18.0, *)) {
    for (NSNumber *status in @[@0, @1, @2]) {
      [self withControlledHealthStore:YES status:status.integerValue run:^(RCTAppleHealthKit *bridge) {
        __block NSUInteger callbacks = 0;
        [bridge getAuthorizationStatus:@{} :^(id value) { callbacks++; XCTAssertEqualObjects(value, (@{ @"stateOfMind": status })); }
                                       :^(__unused NSString *code, __unused NSString *message, __unused NSError *error) { XCTFail(@"Available status must resolve."); }];
        XCTAssertEqual(callbacks, 1u); XCTAssertEqual(statusCount, 1u);
        XCTAssertEqualObjects(observedStatusType, [HKObjectType stateOfMindType]);
        XCTAssertEqual(requestCount, 0u); XCTAssertEqual(saveCount, 0u);
      }];
    }
  } else { XCTSkip(@"State of Mind is unavailable before iOS 18."); }
}

- (void)testValidDailyMoodsPreserveValenceDateAndWriteOnlyPayload {
  if (@available(iOS 18.0, *)) {
    [self withControlledHealthStore:YES status:HKAuthorizationStatusSharingAuthorized run:^(RCTAppleHealthKit *bridge) {
      for (NSString *kind in @[@"very_unpleasant", @"unpleasant", @"neutral", @"pleasant", @"very_pleasant"]) {
        for (NSNumber *valence in @[@(-1.0), @0, @(0.5), @1]) {
          __block NSUInteger callbacks = 0;
          observedSavedObject = nil;
          [bridge saveStateOfMind:@{ @"kind": kind, @"valence": valence, @"date": @"2026-01-07" }
                                 :^(id value) { callbacks++; XCTAssertEqualObjects(value, @YES); }
                                 :^(__unused NSString *code, __unused NSString *message, __unused NSError *error) { XCTFail(@"A valid daily mood must reach the write boundary."); }];
          XCTAssertEqual(callbacks, 1u); XCTAssertTrue([observedSavedObject isKindOfClass:[HKStateOfMind class]]);
          HKStateOfMind *sample = (HKStateOfMind *)observedSavedObject;
          XCTAssertEqual(sample.kind, HKStateOfMindKindDailyMood); XCTAssertEqual(sample.valence, valence.doubleValue);
          XCTAssertEqualObjects(sample.startDate, [NSDate dateWithTimeIntervalSince1970:1767744000]);
          XCTAssertNil(sample.metadata); XCTAssertEqual(sample.labels.count, 0u); XCTAssertEqual(sample.associations.count, 0u);
        }
      }
      XCTAssertEqual(saveCount, 20u); XCTAssertEqual(requestCount, 0u);
      XCTAssertEqualObjects(observedStatusType, [HKObjectType stateOfMindType]);
    }];
  } else { XCTSkip(@"State of Mind is unavailable before iOS 18."); }
}

- (void)testDeniedOrUnavailableWritesNeverReachTheSaveBoundary {
  if (@available(iOS 18.0, *)) {
    NSDictionary *sample = @{ @"kind": @"neutral", @"valence": @0, @"date": @"2026-01-07" };
    [self withControlledHealthStore:YES status:HKAuthorizationStatusSharingDenied run:^(RCTAppleHealthKit *bridge) {
      __block NSUInteger callbacks = 0;
      [bridge saveStateOfMind:sample :^(id value) { callbacks++; XCTAssertEqualObjects(value, @NO); }
                            :^(__unused NSString *code, __unused NSString *message, __unused NSError *error) { XCTFail(@"A denial resolves false."); }];
      XCTAssertEqual(callbacks, 1u); XCTAssertEqual(saveCount, 0u); XCTAssertEqual(requestCount, 0u);
    }];
    [self withControlledHealthStore:NO status:HKAuthorizationStatusSharingAuthorized run:^(RCTAppleHealthKit *bridge) {
      __block NSUInteger callbacks = 0;
      [bridge requestAuthorization:@{} :^(id value) { callbacks++; XCTAssertEqualObjects(value, @NO); }
                                  :^(__unused NSString *code, __unused NSString *message, __unused NSError *error) { XCTFail(@"Unavailable authorization resolves false."); }];
      [bridge getAuthorizationStatus:@{} :^(__unused id value) { XCTFail(@"Unavailable status must reject."); }
                                     :^(NSString *code, NSString *message, __unused NSError *error) {
        callbacks++; XCTAssertEqualObjects(code, @"E_UNAVAILABLE"); XCTAssertGreaterThan(message.length, 0u);
      }];
      [bridge saveStateOfMind:sample :^(__unused id value) { XCTFail(@"Unavailable save must reject."); }
                            :^(NSString *code, NSString *message, __unused NSError *error) {
        callbacks++; XCTAssertEqualObjects(code, @"E_UNAVAILABLE"); XCTAssertGreaterThan(message.length, 0u);
      }];
      XCTAssertEqual(callbacks, 3u); XCTAssertEqual(statusCount, 0u); XCTAssertEqual(saveCount, 0u); XCTAssertEqual(requestCount, 0u);
    }];
  } else { XCTSkip(@"State of Mind is unavailable before iOS 18."); }
}

- (void)testOlderSystemsReportStateOfMindUnavailableWithoutHealthKitAccess {
  if (@available(iOS 18.0, *)) {
    XCTSkip(@"Requires a pre-iOS-18 simulator to exercise the real OS availability branch.");
  } else {
    [self withControlledHealthStore:YES status:HKAuthorizationStatusSharingAuthorized run:^(RCTAppleHealthKit *bridge) {
      __block NSUInteger callbacks = 0;
      [bridge requestAuthorization:@{} :^(id value) { callbacks++; XCTAssertEqualObjects(value, @NO); }
                                  :^(__unused NSString *code, __unused NSString *message, __unused NSError *error) { XCTFail(@"An unsupported authorization request resolves false."); }];
      [bridge getAuthorizationStatus:@{} :^(id value) { callbacks++; XCTAssertEqualObjects(value, (@{ @"stateOfMind": @0 })); }
                                     :^(__unused NSString *code, __unused NSString *message, __unused NSError *error) { XCTFail(@"An unsupported status is not determined."); }];
      [bridge saveStateOfMind:@{ @"kind": @"neutral", @"valence": @0, @"date": @"2026-01-07" }
                             :^(__unused id value) { XCTFail(@"An unsupported write must reject."); }
                             :^(NSString *code, NSString *message, NSError *error) {
        callbacks++; XCTAssertEqualObjects(code, @"E_UNAVAILABLE"); XCTAssertGreaterThan(message.length, 0u); XCTAssertNil(error);
      }];
      XCTAssertEqual(callbacks, 3u);
      XCTAssertEqual(availabilityCount, 0u); XCTAssertEqual(requestCount, 0u);
      XCTAssertEqual(statusCount, 0u); XCTAssertEqual(saveCount, 0u);
    }];
  }
}

- (void)testNativeSaveFailurePreservesTheErrorPayload {
  if (@available(iOS 18.0, *)) {
    [self withControlledHealthStore:YES status:HKAuthorizationStatusSharingAuthorized run:^(RCTAppleHealthKit *bridge) {
      saveError = [NSError errorWithDomain:@"SyntheticHealthStore" code:19 userInfo:@{NSLocalizedDescriptionKey: @"Synthetic save failure"}];
      __block NSUInteger callbacks = 0;
      [bridge saveStateOfMind:@{ @"kind": @"neutral", @"valence": @0, @"date": @"2026-01-07" }
                             :^(__unused id value) { XCTFail(@"A failed native save must reject."); }
                             :^(NSString *code, NSString *message, NSError *error) {
        callbacks++; XCTAssertEqualObjects(code, @"E_SAVE");
        XCTAssertEqualObjects(message, @"Synthetic save failure"); XCTAssertEqual(error, saveError);
      }];
      XCTAssertEqual(callbacks, 1u); XCTAssertEqual(saveCount, 1u);
    }];
  } else { XCTSkip(@"State of Mind is unavailable before iOS 18."); }
}
@end
