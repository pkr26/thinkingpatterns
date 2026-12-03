#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

// Let the application and WebKit process events while a test observation completes.
static void pump(double seconds) {
    NSDate *end = [NSDate dateWithTimeIntervalSinceNow:seconds];
    while (end.timeIntervalSinceNow > 0)
        [[NSRunLoop mainRunLoop] runMode:NSDefaultRunLoopMode
                              beforeDate:[NSDate dateWithTimeIntervalSinceNow:.005]];
}

static id evaluate(WKWebView *view, NSString *script) {
    __block BOOL finished = NO;
    __block id value = nil;
    __block NSError *failure = nil;
    [view evaluateJavaScript:script completionHandler:^(id result, NSError *error) {
        value = result;
        failure = error;
        finished = YES;
    }];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:10];
    while (!finished && deadline.timeIntervalSinceNow > 0) pump(.005);
    if (!finished || failure) {
        fprintf(stderr, "WebKit evaluation failed: %s\n", failure ? failure.localizedDescription.UTF8String : "timeout");
        exit(2);
    }
    return value;
}

static void waitFor(WKWebView *view, NSString *condition) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:12];
    while (deadline.timeIntervalSinceNow > 0) {
        if ([evaluate(view, condition) boolValue]) return;
        pump(.02);
    }
    fprintf(stderr, "WebKit did not reach %s\n", condition.UTF8String);
    exit(3);
}

static NSData *snapshot(WKWebView *view) {
    __block NSImage *image = nil;
    __block BOOL finished = NO;
    [view takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *result, NSError *error) {
        image = result;
        finished = YES;
    }];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:10];
    while (!finished && deadline.timeIntervalSinceNow > 0) pump(.01);
    if (!image) { fprintf(stderr, "No WebKit snapshot\n"); exit(4); }
    NSBitmapImageRep *bitmap = [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
    return [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
}

static void click(NSWindow *window, WKWebView *view, CGFloat x, CGFloat y) {
    NSPoint body = NSMakePoint(x, view.isFlipped ? y : view.bounds.size.height - y);
    NSPoint position = [view convertPoint:body toView:nil];
    for (NSNumber *type in @[@(NSEventTypeLeftMouseDown), @(NSEventTypeLeftMouseUp)]) {
        NSEvent *event = [NSEvent mouseEventWithType:type.unsignedIntegerValue location:position
            modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
            windowNumber:window.windowNumber context:nil eventNumber:1 clickCount:1 pressure:1];
        [window sendEvent:event];
        pump(.08);
    }
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 5) return 1;
        NSURL *url = [NSURL URLWithString:@(argv[1])];
        if (![url.host isEqual:@"127.0.0.1"] || ![url.scheme isEqual:@"http"]) return 1;
        NSString *observer = [NSString stringWithContentsOfFile:@(argv[2])
            encoding:NSUTF8StringEncoding error:nil];
        NSInteger width = atoi(argv[4]);
        if (!observer || width <= 0) return 1;
        [[NSApplication sharedApplication] setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, width, 870)
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        window.releasedWhenClosed = NO;
        WKWebViewConfiguration *config = [WKWebViewConfiguration new];
        config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
        config.preferences.minimumFontSize = [url.query isEqual:@"route=roster"] ? 60 : 48;
        WKWebView *view = [[WKWebView alloc] initWithFrame:window.contentView.bounds configuration:config];
        window.contentView = view;
        [window orderBack:nil];
        [view loadRequest:[NSURLRequest requestWithURL:url]];
        BOOL pairing = [url.query isEqual:@"route=pairing"];
        waitFor(view, [url.query isEqual:@"route=login"] ? @"!!document.querySelector('.field__row input')" :
                @"!!document.querySelector('.toolbar__search input')");
        evaluate(view, @"document.fonts.ready.then(()=>window.fontsFinished=true);true");
        waitFor(view, @"!!window.fontsFinished");
        BOOL search = [url.query isEqual:@"route=roster"];
        if (search) {
            [window makeFirstResponder:view];
            evaluate(view, @"window.subjectControl=document.querySelector('.toolbar__search input');"
                           "subjectControl.scrollIntoView({block:'center',inline:'center',behavior:'instant'});"
                           "subjectControl.focus();window.delivery=[];window.rosterBefore=[...document.querySelectorAll('.patient-name')].map(e=>e.textContent);"
                           "subjectControl.addEventListener('input',e=>delivery.push({trusted:e.isTrusted}),true);true");
            for (NSString *letter in @[@"m", @"a", @"r"]) {
                unsigned short code = [letter isEqual:@"m"] ? 46 : ([letter isEqual:@"a"] ? 0 : 15);
                for (NSNumber *type in @[@(NSEventTypeKeyDown), @(NSEventTypeKeyUp)]) {
                    NSEvent *key = [NSEvent keyEventWithType:type.unsignedIntegerValue location:NSZeroPoint
                        modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
                        context:nil characters:letter charactersIgnoringModifiers:letter isARepeat:NO keyCode:code];
                    [window sendEvent:key];
                    pump(.04);
                }
            }
        } else {
            NSString *label = pairing ? @"Generate pairing code" : @"Create a therapist account instead";
            evaluate(view, [NSString stringWithFormat:
                @"window.subjectControl=[...document.querySelectorAll('button')].find(b=>"
                 "b.textContent==='%@');"
                 "subjectControl.scrollIntoView({block:'center',behavior:'instant'});"
                 "window.delivery=[]; document.addEventListener('click',e=>delivery.push("
                 "{trusted:e.isTrusted,onAction:subjectControl.contains(e.target)}),true);true", label]);
        }
        evaluate(view, @"window.priorStyle=subjectControl.getAttribute('style');"
                       "if(subjectControl.tagName==='INPUT')subjectControl.style.setProperty('caret-color','transparent');true");
        pump(.25);
        NSData *image = snapshot(view);
        NSString *dest = @(argv[3]);
        if (![image writeToFile:[dest stringByAppendingPathExtension:@"png"] atomically:YES]) return 5;
        // Isolate glyph ink from dark card edges. Nothing in the layout or hit test changes.
        evaluate(view, @"subjectControl.style.setProperty('-webkit-text-fill-color','transparent','important');true");
        pump(.12);
        NSData *mask = snapshot(view);
        evaluate(view, @"subjectControl.style.removeProperty('-webkit-text-fill-color');true");
        pump(.12);
        NSData *repaint = snapshot(view);
        if (![mask writeToFile:[dest stringByAppendingString:@"-mask.png"] atomically:YES] ||
            ![repaint writeToFile:[dest stringByAppendingString:@"-repaint.png"] atomically:YES]) return 5;
        evaluate(view, @"if(priorStyle===null)subjectControl.removeAttribute('style');"
                       "else subjectControl.setAttribute('style',priorStyle);true");
        NSString *read = [NSString stringWithFormat:
            @"%@;measureControlInk('%@','%@','%@').then(result=>window.observation=result).catch(e=>window.observation={error:String(e)});true",
            observer, [image base64EncodedStringWithOptions:0], [mask base64EncodedStringWithOptions:0], [repaint base64EncodedStringWithOptions:0]];
        evaluate(view, read);
        waitFor(view, @"!!window.observation");
        NSDictionary *measurement = evaluate(view, @"window.observation");
        if (measurement[@"error"]) { fprintf(stderr, "%s\n", measurement.description.UTF8String); return 6; }
        if (!search) {
            NSDictionary *point = measurement[@"point"];
            click(window, view, [point[@"x"] doubleValue], [point[@"y"] doubleValue]);
            pump(.12);
        }
        NSDictionary *report = @{
            @"measurement": measurement, @"delivery": evaluate(view, @"window.delivery"),
            @"registrationOpened": evaluate(view,
                @"[...document.querySelectorAll('button')].some(b=>b.textContent==='Back to sign in')"),
            @"width": @(width), @"minimumFont": @(config.preferences.minimumFontSize),
            @"webkit": [[NSBundle bundleForClass:WKWebView.class] objectForInfoDictionaryKey:@"CFBundleVersion"] ?: @"unknown",
            @"os": NSProcessInfo.processInfo.operatingSystemVersionString
        };
        NSData *json = [NSJSONSerialization dataWithJSONObject:report options:NSJSONWritingPrettyPrinted error:nil];
        [view stopLoading];
        [window orderOut:nil];
        return [json writeToFile:[dest stringByAppendingPathExtension:@"json"] atomically:YES] ? 0 : 7;
    }
}
