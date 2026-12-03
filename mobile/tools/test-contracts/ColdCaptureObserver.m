// Compiled by the simulator startup test and loaded into its private app copy.
#import <TargetConditionals.h>
#import <UIKit/UIKit.h>
#import <objc/runtime.h>
#import <stdatomic.h>
#import <stdio.h>
#import <unistd.h>

#if !TARGET_OS_SIMULATOR
#error This observer is for an iOS simulator test.
#endif

static NSString *launchNonce;
static NSUInteger sequence;
static atomic_uint sensorReads;

static BOOL capturedAtLaunch(UIScreen *screen, SEL command) {
  atomic_fetch_add_explicit(&sensorReads, 1, memory_order_relaxed);
  return YES;
}

static void record(NSMutableDictionary *event) {
  event[@"sequence"] = @(++sequence);
  event[@"pid"] = @(getpid());
  event[@"nonce"] = launchNonce;
  event[@"mainThread"] = @(NSThread.isMainThread);
  NSData *json = [NSJSONSerialization dataWithJSONObject:event options:0 error:nil];
  NSString *path = [NSHomeDirectory() stringByAppendingPathComponent:
                    @"Documents/capture-launch-events.jsonl"];
  FILE *file = fopen(path.fileSystemRepresentation, "ab");
  if (file) {
    fwrite(json.bytes, 1, json.length, file);
    fputc('\n', file);
    fclose(file);
  }
}

static void observeLifecycle(NSNotification *notification) {
  if (!NSThread.isMainThread) return;
  UIApplication *app = UIApplication.sharedApplication;
  id<UIApplicationDelegate> delegate = app.delegate;
  UIWindow *window = [delegate respondsToSelector:@selector(window)] ? delegate.window : nil;
  UIWindowScene *scene = window.windowScene;
  BOOL connected = scene && [app.connectedScenes containsObject:scene]
                         && [scene.windows containsObject:window];
  BOOL visible = window && !window.hidden && window.alpha >= 0.99
                        && !CGRectIsEmpty(window.bounds) && window.rootViewController;
  NSMutableArray *curtains = [NSMutableArray array];
  for (UIView *view in window.subviews) {
    if (![view.accessibilityLabel isEqualToString:@"Fathom privacy screen"]) continue;
    [curtains addObject:@{
      @"label": view.accessibilityLabel,
      @"front": @(view == window.subviews.lastObject),
      @"fillsWindow": @(CGRectEqualToRect(view.frame, window.bounds)),
      @"modal": @(view.accessibilityViewIsModal),
      @"accessibilityElement": @(view.isAccessibilityElement),
      @"visible": @(!view.hidden && view.alpha >= 0.99)
    }];
  }
  record([@{
    @"event": notification.name,
    @"subjectMatchesApplication": @(notification.object == app),
    @"subjectMatchesScene": @(scene && notification.object == scene),
    @"applicationState": @(app.applicationState),
    @"sceneState": @(scene ? scene.activationState : UISceneActivationStateUnattached),
    @"sceneConnected": @(connected),
    @"visible": @(visible),
    @"keyWindow": @(window.isKeyWindow),
    @"sensorReadsBeforeObservation": @(atomic_load_explicit(&sensorReads, memory_order_relaxed)),
    @"curtains": curtains
  } mutableCopy]);
}

@interface FathomColdCaptureObserver : NSObject
@end

@implementation FathomColdCaptureObserver
+ (void)load {
  @autoreleasepool {
    launchNonce = [NSProcessInfo.processInfo.environment[@"FATHOM_OWNED_STARTUP_NONCE"] copy];
    if (!launchNonce.length || ![NSBundle.mainBundle.bundleIdentifier isEqualToString:@"com.mindpattern"]) return;
    // Supply only the public capture signal before UIApplicationMain. UIKit
    // delivers the notifications and the app creates its window normally.
    Method sensor = class_getInstanceMethod(UIScreen.class, @selector(isCaptured));
    if (!sensor || method_getNumberOfArguments(sensor) != 2) return;
    method_setImplementation(sensor, (IMP)capturedAtLaunch);
    NSArray *notifications = @[UIApplicationWillEnterForegroundNotification,
                               UISceneDidActivateNotification,
                               UIApplicationDidBecomeActiveNotification];
    for (NSString *name in notifications) {
      [NSNotificationCenter.defaultCenter addObserverForName:name object:nil queue:nil
        usingBlock:^(NSNotification *note) { observeLifecycle(note); }];
    }
    record([@{@"event": @"sensor-and-notification-observer-installed", @"sensorValue": @YES} mutableCopy]);
  }
}
@end
