/**
 * Add iOS 18 State of Mind support to the React Native HealthKit module.
 * Daily mood check-ins request write-only access. Availability checks keep
 * the module usable on earlier iOS versions.
 */
#import <Foundation/Foundation.h>
#import <HealthKit/HealthKit.h>
#import <React/RCTBridgeModule.h>

#import "RCTAppleHealthKit.h"
#import <math.h>

@interface RCTAppleHealthKit (MindPatternStateOfMind)
@end

static NSString *const kBridgeErrorDomain = @"MindPatternHealthBridge";

// The five valence classifications the JS seam may send (the label is
// advisory context from the check-in; HealthKit's own valence integer is
// the authoritative value and is what gets written).
static NSSet<NSString *> *ValidKindLabels(void) {
  static NSSet<NSString *> *labels;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    labels = [NSSet setWithArray:@[
      @"very_unpleasant", @"unpleasant", @"neutral", @"pleasant", @"very_pleasant"
    ]];
  });
  return labels;
}

// The share type every method here touches: the State of Mind category,
// WRITE-only by construction (it is never passed as a read type).
static HKStateOfMindType *StateOfMindShareType(void) {
  if (@available(iOS 18.0, *)) {
    return [HKObjectType stateOfMindType];
  }
  return nil;
}

@implementation RCTAppleHealthKit (MindPatternStateOfMind)

/**
 * Ask (or re-ask) for WRITE access to the State of Mind category.
 * HealthKit quirk this implements for the seam: the request call itself
 * resolves even when the user denies, so the authorization status is
 * consulted afterwards — only an explicit sharingDenied answers false.
 * `scopes` is accepted (and ignored) for signature parity with the
 * community package's other methods; the scope is fixed to the single
 * State-of-Mind write category by design, so a caller cannot widen it.
 */
RCT_EXPORT_METHOD(requestAuthorization
                  : (NSDictionary *)scopes
                  : (RCTPromiseResolveBlock)resolve
                  : (RCTPromiseRejectBlock)reject)
{
  (void)scopes;
  if (@available(iOS 18.0, *)) {
    if (![HKHealthStore isHealthDataAvailable]) {
      resolve(@(NO));
      return;
    }
    HKHealthStore *store = [[HKHealthStore alloc] init];
    HKStateOfMindType *type = StateOfMindShareType();
    [store requestAuthorizationToShareTypes:[NSSet setWithObject:type]
                                  readTypes:nil
                                 completion:^(__unused BOOL granted, NSError *_Nullable error) {
                                   if (error != nil) {
                                     reject(@"E_AUTHORIZATION",
                                            error.localizedDescription ?: @"authorization failed",
                                            error);
                                     return;
                                   }
                                   // The request resolves on denial too —
                                   // only the post-hoc status is truth.
                                   HKAuthorizationStatus status = [store authorizationStatusForType:type];
                                   resolve(@(status != HKAuthorizationStatusSharingDenied));
                                 }];
    return;
  }
  // Pre-iOS-18: State of Mind does not exist; report unavailable, not broken.
  resolve(@(NO));
}

/**
 * Report the current authorization status for the State of Mind category,
 * shaped { stateOfMind: <HKAuthorizationStatus> } (0 notDetermined,
 * 1 sharingDenied, 2 sharingAuthorized) exactly as the JS seam reads it.
 */
RCT_EXPORT_METHOD(getAuthorizationStatus
                  : (NSDictionary *)scopes
                  : (RCTPromiseResolveBlock)resolve
                  : (RCTPromiseRejectBlock)reject)
{
  (void)scopes;
  if (@available(iOS 18.0, *)) {
    if (![HKHealthStore isHealthDataAvailable]) {
      reject(@"E_UNAVAILABLE", @"HealthKit data is not available on this device", nil);
      return;
    }
    HKHealthStore *store = [[HKHealthStore alloc] init];
    HKAuthorizationStatus status = [store authorizationStatusForType:StateOfMindShareType()];
    resolve(@{ @"stateOfMind": @(status) });
    return;
  }
  resolve(@{ @"stateOfMind": @(0) }); // notDetermined on systems without the type
}

/**
 * Persist ONE mood check-in as an HKStateOfMind daily-mood sample:
 * { kind, valence, date } where valence is HealthKit's continuous -1..1
 * classification and date is an ISO-8601 local calendar day ("yyyy-MM-dd",
 * interpreted in the device's local calendar). Out-of-range valences and
 * unknown kind labels are rejected — a hostile caller must not be able to
 * write arbitrary HealthKit payloads through this bridge.
 */
RCT_EXPORT_METHOD(saveStateOfMind
                  : (NSDictionary *)sample
                  : (RCTPromiseResolveBlock)resolve
                  : (RCTPromiseRejectBlock)reject)
{
  if (![sample isKindOfClass:[NSDictionary class]]) {
    reject(@"E_ARGUMENT", @"saveStateOfMind expects a sample object", nil);
    return;
  }
  NSString *kind = sample[@"kind"];
  if (![kind isKindOfClass:[NSString class]] || ![ValidKindLabels() containsObject:kind]) {
    reject(@"E_ARGUMENT", @"saveStateOfMind: unknown kind label", nil);
    return;
  }
  NSNumber *valenceNumber = sample[@"valence"];
  if (![valenceNumber isKindOfClass:[NSNumber class]]) {
    reject(@"E_ARGUMENT", @"saveStateOfMind: valence must be a number", nil);
    return;
  }
  const double valence = valenceNumber.doubleValue;
  if (!isfinite(valence) || valence < -1.0 || valence > 1.0) {
    reject(@"E_ARGUMENT", @"saveStateOfMind: valence must be within [-1, 1]", nil);
    return;
  }
  NSString *dateISO = sample[@"date"];
  if (![dateISO isKindOfClass:[NSString class]]) {
    reject(@"E_ARGUMENT", @"saveStateOfMind: date must be an ISO calendar day", nil);
    return;
  }
  NSDateFormatter *formatter = [[NSDateFormatter alloc] init];
  formatter.locale = [[NSLocale alloc] initWithLocaleIdentifier:@"en_US_POSIX"];
  formatter.dateFormat = @"yyyy-MM-dd";
  // A local day can begin after midnight. Allow that time adjustment, then
  // reject dates that rolled into a different day or changed spelling.
  formatter.lenient = YES;
  NSDate *date = [formatter dateFromString:dateISO];
  if (date == nil || ![[formatter stringFromDate:date] isEqualToString:dateISO]) {
    reject(@"E_ARGUMENT", @"saveStateOfMind: date must be yyyy-MM-dd", nil);
    return;
  }

  if (@available(iOS 18.0, *)) {
    if (![HKHealthStore isHealthDataAvailable]) {
      reject(@"E_UNAVAILABLE", @"HealthKit data is not available on this device", nil);
      return;
    }
    HKHealthStore *store = [[HKHealthStore alloc] init];
    HKStateOfMindType *type = StateOfMindShareType();
    // Mirror the seam's write path: consult the status before writing so
    // a denial answers false here instead of failing inside the save.
    HKAuthorizationStatus status = [store authorizationStatusForType:type];
    if (status == HKAuthorizationStatusSharingDenied) {
      resolve(@(NO));
      return;
    }
    HKStateOfMind *stateOfMind = [HKStateOfMind stateOfMindWithDate:date
                                                                kind:HKStateOfMindKindDailyMood
                                                             valence:valence
                                                              labels:nil
                                                        associations:nil
                                           metadata:nil];
    [store saveObject:stateOfMind
        withCompletion:^(__unused BOOL success, NSError *_Nullable error) {
          if (error != nil) {
            reject(@"E_SAVE", error.localizedDescription ?: @"saving the state of mind failed", error);
            return;
          }
          resolve(@(YES));
        }];
    return;
  }
  reject(@"E_UNAVAILABLE", @"State of Mind requires iOS 18 or later", nil);
}

@end
