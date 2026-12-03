// App-host XCTest regression for native HealthKit event delivery compatibility.
#import <XCTest/XCTest.h>
#import <React/RCTBridgeModule.h>
#import <RNAppleHealthKit/RCTAppleHealthKit.h>

@interface RCTAppleHealthKit (NativeEventCompatibilityInspection)
- (void)emitEventInternal:(NSNotification *)notification;
- (void)emitEventWithName:(NSString *)name andPayload:(NSDictionary *)payload;
@end

@interface NativeHealthEventCompatibilityTests : XCTestCase
@end

@implementation NativeHealthEventCompatibilityTests

- (void)testUsesInjectedBridgelessCallableModuleAndPreservesListenerGate
{
  // This is the real compiled package singleton and its real event method.
  // The sole seam records the RN-to-JavaScript invocation boundary.
  RCTAppleHealthKit *module = [RCTAppleHealthKit new];
  RCTCallableJSModules *previous = module.callableJSModules;
  BOOL previousHasListeners = module.hasListeners;
  RCTCallableJSModules *injected = [RCTCallableJSModules new];
  NSMutableArray<NSDictionary *> *events = [NSMutableArray new];
  [injected setBridgelessJSModuleMethodInvoker:^(NSString *name, NSString *method,
                                                NSArray *arguments, dispatch_block_t completion) {
    [events addObject:@{ @"module": name, @"method": method, @"args": arguments }];
    if (completion) {
      completion();
    }
  }];
  NSString *eventName = @"change:steps";
  NSDictionary *payload = @{ @"steps": @7 };
  BOOL added = NO;
  @try {
    module.callableJSModules = injected;
    [module addListener:eventName];
    added = YES;
    module.hasListeners = YES;
    [module emitEventInternal:[NSNotification notificationWithName:eventName object:nil userInfo:payload]];
    XCTAssertEqual(module.callableJSModules, injected);
    XCTAssertEqualObjects(events, (@[ @{ @"module": @"RCTDeviceEventEmitter", @"method": @"emit",
                                       @"args": @[ eventName, payload ] } ]));

    module.hasListeners = NO;
    [module emitEventInternal:[NSNotification notificationWithName:eventName object:nil userInfo:payload]];
    XCTAssertEqual(events.count, 1U);
    XCTAssertEqual(module.callableJSModules, injected);

    module.hasListeners = YES;
    [module emitEventInternal:[NSNotification notificationWithName:eventName object:nil userInfo:nil]];
    XCTAssertEqual(events.count, 2U);
    XCTAssertEqualObjects(events.lastObject[@"args"], (@[ eventName ]));
    XCTAssertEqual(module.callableJSModules, injected);
  } @finally {
    if (added) {
      [module removeListeners:1];
    }
    module.hasListeners = previousHasListeners;
    module.callableJSModules = previous;
  }
}

- (void)testPublishedNativeEventNamesAreUniqueAndWellFormed
{
  RCTAppleHealthKit *module = [RCTAppleHealthKit new];
  NSArray<NSString *> *names = [module supportedEvents];
  XCTAssertNotNil(names);
  if (names == nil) return;
  XCTAssertEqual([NSSet setWithArray:names].count, names.count, @"Two HealthKit subscriptions must not alias the same event name.");
  XCTAssertTrue([names containsObject:@"change:steps"]);
  XCTAssertTrue([names containsObject:@"healthKit:StepCount:sample"]);
  XCTAssertTrue([names containsObject:@"healthKit:MindfulSession:new"]);
  NSRegularExpression *shape = [NSRegularExpression regularExpressionWithPattern:@"^healthKit:[A-Z][A-Za-z0-9]+:(new|failure|enabled|sample|setup:success|setup:failure)$" options:0 error:nil];
  for (NSString *name in names) {
    if ([name isEqualToString:@"change:steps"]) continue;
    XCTAssertNotNil([shape firstMatchInString:name options:0 range:NSMakeRange(0, name.length)], @"Unsupported native event identifier: %@", name);
  }
}

- (void)testRealNotificationDeliveryTracksFirstAndLastListener
{
  RCTAppleHealthKit *module = [RCTAppleHealthKit new];
  RCTCallableJSModules *previous = module.callableJSModules;
  RCTCallableJSModules *injected = [RCTCallableJSModules new];
  NSMutableArray<NSDictionary *> *events = [NSMutableArray new];
  [injected setBridgelessJSModuleMethodInvoker:^(NSString *name, NSString *method,
                                               NSArray *arguments, dispatch_block_t completion) {
    [events addObject:@{ @"module": name, @"method": method, @"args": arguments }];
    if (completion) completion();
  }];
  NSUInteger listeners = 0;
  @try {
    module.callableJSModules = injected;
    [module addListener:@"change:steps"]; listeners++;
    XCTAssertTrue(module.hasListeners, @"The first subscription must enable HealthKit observation.");
    NSDictionary *payload = @{ @"steps": @12 };
    [module emitEventWithName:@"change:steps" andPayload:payload];
    XCTAssertEqualObjects(events, (@[ @{ @"module": @"RCTDeviceEventEmitter", @"method": @"emit", @"args": @[ @"change:steps", payload ] } ]));

    [module addListener:@"healthKit:StepCount:sample"]; listeners++;
    [module emitEventWithName:@"healthKit:StepCount:sample" andPayload:@{ @"synthetic": @YES }];
    XCTAssertEqual(events.count, 2u, @"Adding another JS listener must not duplicate native notification delivery.");
    [module removeListeners:1]; listeners--;
    XCTAssertTrue(module.hasListeners, @"Observation must remain active for the remaining subscription.");
    [module emitEventWithName:@"change:steps" andPayload:nil];
    XCTAssertEqual(events.count, 3u);
    XCTAssertEqualObjects(events.lastObject[@"args"], (@[ @"change:steps" ]));
    [module removeListeners:1]; listeners--;
    XCTAssertFalse(module.hasListeners, @"HealthKit observers must see that the last subscription has ended.");
    [module emitEventWithName:@"change:steps" andPayload:payload];
    XCTAssertEqual(events.count, 3u, @"The last listener's removal must stop notification delivery.");

    [module addListener:@"change:steps"]; listeners++;
    XCTAssertTrue(module.hasListeners, @"Reopening a subscription must re-enable observation.");
    [module emitEventWithName:@"change:steps" andPayload:payload];
    XCTAssertEqual(events.count, 4u, @"Reopening a listener must install exactly one native observer.");
    XCTAssertEqual(module.callableJSModules, injected);
  } @finally {
    if (listeners) [module removeListeners:listeners];
    module.callableJSModules = previous;
  }
}

@end
