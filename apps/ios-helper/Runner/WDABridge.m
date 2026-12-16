#import "WDABridge.h"

#import <ImageIO/ImageIO.h>
#import <UIKit/UIKit.h>
#import <os/lock.h>
@import UniformTypeIdentifiers;

#import "FBActiveAppDetectionPoint.h"
#import "FBConfiguration.h"
#import "FBElementTypeTransformer.h"
#import "FBElementUtils.h"
#import "FBHTTPServer.h"
#import "FBMathUtils.h"
#import "FBScreen.h"
#import "FBScreenshot.h"
#import "FBXCAXClientProxy.h"
#import "FBXCAccessibilityElement.h"
#import "FBXCElementSnapshot.h"
#import "FBXCTestDaemonsProxy.h"
#import "XCAXClient_iOS.h"
#import "XCAXClient_iOS+FBSnapshotReqParams.h"
#import "XCPointerEventPath.h"
#import "XCSynthesizedEventRecord.h"
#import "XCTestPrivateSymbols.h"
#import "XCUIApplication.h"
#import "XCUIApplication+FBHelpers.h"
#import "XCUIDevice.h"
#import "XCUIDevice+FBHelpers.h"
#import "XCUIElement+FBTyping.h"
#import "XCUIScreen.h"

static NSString *const TEASpringBoardBundleId = @"com.apple.springboard";
static NSString *const TEAWDAErrorDomain = @"dev.tea.helper.wda";
static NSString *const TEAWDAErrorNameKey = @"TEAWDAErrorName";
static NSString *const TEAWDAErrorIsTimeoutKey = @"TEAWDAErrorIsTimeout";

static const NSTimeInterval TEAStartupAXTimeoutSec = 4.0;
// Keep WDA accessibilityDeadline disabled (0.0) so WDA's swizzled snapshot path does not
// swallow cold-start kAXErrorServerNotFound into an "unresponsive within 1.0s" timeout error;
// startup _setAXTimeout (4.0s) bounds actual AX IPC hangs cleanly.
static const NSTimeInterval TEAStartupAccessibilityDeadlineSec = 0.0;
static const NSTimeInterval TEAReadinessIdleCheckTimeoutSec = 0.5;
static const NSUInteger TEADefaultMaxTypingFrequency = 30;

#pragma mark - Value Objects

@implementation TEAWDADisplayMetrics
- (instancetype)initWithWidthPt:(double)widthPt heightPt:(double)heightPt scale:(double)scale
                        widthPx:(NSInteger)widthPx heightPx:(NSInteger)heightPx
           interfaceOrientation:(NSInteger)interfaceOrientation
{
  if ((self = [super init])) {
    _widthPt = widthPt; _heightPt = heightPt; _scale = scale;
    _widthPx = widthPx; _heightPx = heightPx; _interfaceOrientation = interfaceOrientation;
  }
  return self;
}
@end

@implementation TEAWDAHitTestResult
- (instancetype)initWithPid:(pid_t)pid windowContextID:(int64_t)windowContextID bundleId:(nullable NSString *)bundleId
{
  if ((self = [super init])) {
    _pid = pid; _windowContextID = windowContextID; _bundleId = [bundleId copy];
  }
  return self;
}
@end

@implementation TEAWDAElementProbe
+ (instancetype)invalidProbe
{
  return [[self alloc] initWithValid:NO hasIsVisible:NO visible:NO hasVisiblePoint:NO
                        visiblePoint:CGPointZero frame:CGRectZero pid:0 windowContextID:0];
}
- (instancetype)initWithValid:(BOOL)valid hasIsVisible:(BOOL)hasIsVisible visible:(BOOL)visible
              hasVisiblePoint:(BOOL)hasVisiblePoint visiblePoint:(CGPoint)visiblePoint
                        frame:(CGRect)frame pid:(pid_t)pid windowContextID:(int64_t)windowContextID
{
  if ((self = [super init])) {
    _valid = valid; _hasIsVisible = hasIsVisible; _visible = visible;
    _hasVisiblePoint = hasVisiblePoint; _visiblePoint = visiblePoint;
    _frame = frame; _pid = pid; _windowContextID = windowContextID;
  }
  return self;
}
@end

@implementation TEAWDAAxAppEntry
- (instancetype)initWithBundleId:(NSString *)bundleId pid:(pid_t)pid axElement:(id)axElement
{
  if ((self = [super init])) {
    _bundleId = [bundleId copy]; _pid = pid; _axElement = axElement;
  }
  return self;
}
@end

@implementation TEAWDAForegroundResolution
- (instancetype)initWithActiveApp:(nullable TEAWDAAxAppEntry *)activeApp
               fallbackRegularApp:(nullable TEAWDAAxAppEntry *)fallbackRegularApp
{
  if ((self = [super init])) {
    _activeApp = activeApp; _fallbackRegularApp = fallbackRegularApp;
  }
  return self;
}
@end

@implementation TEAWDACapturedJpeg
- (instancetype)initWithData:(NSData *)data widthPx:(NSInteger)widthPx heightPx:(NSInteger)heightPx
{
  if ((self = [super init])) {
    _data = [data copy]; _widthPx = widthPx; _heightPx = heightPx;
  }
  return self;
}
@end

@implementation TEAWDAHttpRequest
- (instancetype)initWithMethod:(NSString *)method path:(NSString *)path
                   queryParams:(NSDictionary<NSString *, NSString *> *)queryParams body:(NSData *)body
{
  if ((self = [super init])) {
    _method = [method copy]; _path = [path copy]; _queryParams = [queryParams copy]; _body = [body copy];
  }
  return self;
}
@end

@implementation TEAWDAHttpResponse
- (instancetype)initWithStatusCode:(NSInteger)statusCode contentType:(NSString *)contentType
                      extraHeaders:(NSDictionary<NSString *, NSString *> *)extraHeaders body:(NSData *)body
{
  if ((self = [super init])) {
    _statusCode = statusCode; _contentType = [contentType copy];
    _extraHeaders = [extraHeaders copy]; _body = [body copy];
  }
  return self;
}
@end

#pragma mark - Minimal Last-Foreground State (iOS 26 TCC-alert demotion guard)

static NSLock *TEALastForegroundLock(void)
{
  static NSLock *lock = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{ lock = [[NSLock alloc] init]; });
  return lock;
}

static TEAWDAAxAppEntry * _Nullable TEALastForegroundEntry = nil;

static TEAWDAAxAppEntry * _Nullable TEAReadLastForeground(void)
{
  NSLock *lock = TEALastForegroundLock();
  [lock lock];
  TEAWDAAxAppEntry *entry = TEALastForegroundEntry;
  [lock unlock];
  return entry;
}

static void TEARecordLastForeground(
  NSString * _Nullable bundleId,
  pid_t pid,
  id<FBXCAccessibilityElement> _Nullable axElement
)
{
  NSLock *lock = TEALastForegroundLock();
  [lock lock];
  if (bundleId.length > 0 && pid > 0) {
    id resolvedAx = axElement;
    if (resolvedAx == nil && TEALastForegroundEntry.pid == pid &&
        [TEALastForegroundEntry.bundleId isEqualToString:bundleId]) {
      resolvedAx = TEALastForegroundEntry.axElement;
    }
    if (resolvedAx != nil) {
      TEALastForegroundEntry = [[TEAWDAAxAppEntry alloc] initWithBundleId:bundleId pid:pid axElement:resolvedAx];
    }
  } else {
    TEALastForegroundEntry = nil;
  }
  [lock unlock];
}

#pragma mark - Internal Helpers

static NSError *TEAMakeWDAError(NSString *errorName, BOOL isTimeout, NSString *message)
{
  return [NSError errorWithDomain:TEAWDAErrorDomain
                             code:(isTimeout ? 2 : 1)
                         userInfo:@{
    NSLocalizedDescriptionKey: message ?: @"Unknown WDA bridge error.",
    TEAWDAErrorNameKey: errorName.length > 0 ? errorName : @"WDABridgeError",
    TEAWDAErrorIsTimeoutKey: @(isTimeout),
  }];
}

static BOOL TEAIsIgnoredHelperBundleId(NSString * _Nullable bundleId)
{
  if (bundleId == nil) { return YES; }
  NSString *lowered = [[bundleId stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet] lowercaseString];
  if (lowered.length == 0 || [lowered isEqualToString:@"unknown"] || [lowered isEqualToString:@"com.apple.inputui"]) {
    return YES;
  }
  if ([lowered isEqualToString:@"dev.tea.helper"] || [lowered hasPrefix:@"dev.tea.helper."] ||
      [lowered isEqualToString:@"dev.tea.ioshelper"] || [lowered hasPrefix:@"dev.tea.ioshelper."] ||
      [lowered hasSuffix:@".xctrunner"]) {
    return YES;
  }
  NSString *mainBundleId = NSBundle.mainBundle.bundleIdentifier.lowercaseString;
  return mainBundleId.length > 0 && [lowered isEqualToString:mainBundleId];
}

static NSString * _Nullable TEAResolveBundleIdForPID(pid_t pid)
{
  if (pid <= 0) { return nil; }
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  if (sysAx != nil && sysAx.processIdentifier == pid) { return TEASpringBoardBundleId; }
  NSString *bid = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:pid].bundleID;
  if (bid.length > 0 && ![bid isEqualToString:@"unknown"]) { return bid; }
  TEAWDAAxAppEntry *lastFg = TEAReadLastForeground();
  return (lastFg.pid == pid) ? lastFg.bundleId : nil;
}

static NSArray<TEAWDAAxAppEntry *> *TEAResolveActiveAxEntries(void)
{
  FBXCAXClientProxy *axProxy = FBXCAXClientProxy.sharedClient;
  NSArray<id<FBXCAccessibilityElement>> *axElements = [axProxy activeApplications] ?: @[];
  NSMutableArray<TEAWDAAxAppEntry *> *entries = [NSMutableArray arrayWithCapacity:axElements.count];

  for (id<FBXCAccessibilityElement> axEl in axElements) {
    pid_t pid = axEl.processIdentifier;
    NSString *bundleId = pid > 0 ? [axProxy monitoredApplicationWithProcessIdentifier:pid].bundleID : nil;
    if (bundleId.length == 0 || [bundleId isEqualToString:@"unknown"]) {
      NSArray<NSDictionary<NSString *, id> *> *infos = [XCUIApplication fb_appsInfoWithAxElements:@[axEl]] ?: @[];
      NSDictionary<NSString *, id> *info = infos.firstObject;
      if (pid <= 0 && info != nil) { pid = (pid_t)[info[@"pid"] intValue]; }
      if ([info[@"bundleId"] isKindOfClass:NSString.class]) { bundleId = info[@"bundleId"]; }
    }
    if (bundleId.length == 0 || [bundleId isEqualToString:@"unknown"]) { continue; }
    [entries addObject:[[TEAWDAAxAppEntry alloc] initWithBundleId:bundleId pid:pid axElement:axEl]];
  }
  return entries;
}

static BOOL TEAIsFiniteNonEmptyFrame(CGRect frame)
{
  return !CGRectIsNull(frame) && !CGRectIsInfinite(frame) &&
    isfinite(frame.origin.x) && isfinite(frame.origin.y) &&
    isfinite(frame.size.width) && isfinite(frame.size.height) &&
    frame.size.width > 0.0 && frame.size.height > 0.0;
}

static BOOL TEASnapshotContainsBlockingAlert(id<FBXCElementSnapshot> snapshot)
{
  XCUIElementType type = snapshot.elementType;
  if ((type == XCUIElementTypeAlert || type == XCUIElementTypeSheet || type == XCUIElementTypeDialog) &&
      TEAIsFiniteNonEmptyFrame(snapshot.frame))
  {
    return YES;
  }
  for (id<FBXCElementSnapshot> child in snapshot.children) {
    if (TEASnapshotContainsBlockingAlert(child)) {
      return YES;
    }
  }
  return NO;
}

static BOOL TEASpringBoardHasBlockingAlert(void)
{
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  if (sysAx == nil) { return NO; }
  NSError *snapError = nil;
  id<FBXCElementSnapshot> snapshot = [FBXCAXClientProxy.sharedClient snapshotForElement:sysAx
                                                                             attributes:@[
    @"XC_kAXXCAttributeElementType",
    @"XC_kAXXCAttributeFrame",
  ]
                                                                                inDepth:YES
                                                                                  error:&snapError];
  if (snapshot == nil) { return NO; }
  return TEASnapshotContainsBlockingAlert(snapshot);
}

static UIInterfaceOrientation TEAQueryInterfaceOrientationForPID(pid_t pid)
{
  if (pid <= 0) { return UIInterfaceOrientationUnknown; }
  XCUIApplication *app = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:pid];
  if (app == nil) { return UIInterfaceOrientationUnknown; }
  UIInterfaceOrientation orientation = UIInterfaceOrientationUnknown;
  @try {
    orientation = app.interfaceOrientation;
  } @catch (NSException *_) {
    orientation = UIInterfaceOrientationUnknown;
  }
  switch (orientation) {
    case UIInterfaceOrientationPortrait:
    case UIInterfaceOrientationPortraitUpsideDown:
    case UIInterfaceOrientationLandscapeLeft:
    case UIInterfaceOrientationLandscapeRight:
      return orientation;
    default:
      return UIInterfaceOrientationUnknown;
  }
}

static BOOL TEACheckEventLoopIdle(pid_t pid, NSString *bundleId, NSTimeInterval timeout, NSString * _Nullable * _Nullable outDetail)
{
  if (outDetail != NULL) { *outDetail = nil; }
  if ([bundleId isEqualToString:TEASpringBoardBundleId]) { return YES; }
  if (pid <= 0) {
    if (outDetail != NULL) {
      *outDetail = [NSString stringWithFormat:@"Target app '%@' is starting up and has not registered with the accessibility server yet.", bundleId];
    }
    return NO;
  }
  XCUIApplication *app = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:pid];
  if (app == nil) {
    if (outDetail != NULL) {
      *outDetail = [NSString stringWithFormat:@"Target app '%@' is starting up and has not registered with the accessibility server yet.", bundleId];
    }
    return NO;
  }

  NSTimeInterval effectiveTimeout = timeout > 0 ? timeout : TEAReadinessIdleCheckTimeoutSec;
  dispatch_semaphore_t sem = dispatch_semaphore_create(0);
  __block os_unfair_lock stateLock = OS_UNFAIR_LOCK_INIT;
  __block BOOL completed = NO;
  __block BOOL respondedOk = NO;
  __block NSError *idleError = nil;
  [FBXCAXClientProxy.sharedClient notifyWhenEventLoopIsIdleForApplication:app reply:^(id _Nullable result, NSError * _Nullable err) {
    os_unfair_lock_lock(&stateLock);
    BOOL shouldSignal = !completed;
    if (shouldSignal) {
      completed = YES;
      respondedOk = (err == nil);
      idleError = err;
    }
    os_unfair_lock_unlock(&stateLock);
    if (shouldSignal) {
      dispatch_semaphore_signal(sem);
    }
  }];
  long waited = dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(effectiveTimeout * NSEC_PER_SEC)));
  BOOL okCopy = NO;
  NSError *errCopy = nil;
  os_unfair_lock_lock(&stateLock);
  completed = YES;
  okCopy = respondedOk;
  errCopy = idleError;
  os_unfair_lock_unlock(&stateLock);
  if (waited == 0 && okCopy) {
    return YES;
  }
  if (outDetail != NULL) {
    if (waited != 0) {
      *outDetail = [NSString stringWithFormat:@"Target app '%@' did not confirm its main run loop is responsive within %.1fs.", bundleId, effectiveTimeout];
    } else {
      NSString *token = errCopy.domain.length > 0
        ? [NSString stringWithFormat:@"%@#%ld", errCopy.domain, (long)errCopy.code]
        : @"RunLoopNotIdle";
      *outDetail = [NSString stringWithFormat:@"Target app '%@' main run loop check failed (%@).", bundleId, token];
    }
  }
  return NO;
}

static BOOL TEAIsTimeoutError(NSError * _Nullable err)
{
  NSError *cur = err;
  for (NSUInteger depth = 0; cur != nil && depth < 6; depth++) {
    NSString *desc = cur.localizedDescription;
    if (desc.length > 0 &&
        ([desc rangeOfString:@"timeout" options:NSCaseInsensitiveSearch].location != NSNotFound ||
         [desc rangeOfString:@"timed out" options:NSCaseInsensitiveSearch].location != NSNotFound ||
         [desc rangeOfString:@"did not confirm its main run loop is responsive" options:NSCaseInsensitiveSearch].location != NSNotFound)) {
      return YES;
    }
    id underlying = cur.userInfo[NSUnderlyingErrorKey];
    cur = [underlying isKindOfClass:NSError.class] ? (NSError *)underlying : nil;
  }
  return NO;
}

static TEAWDAForegroundResolution *TEAResolveForegroundFromEntries(NSArray<TEAWDAAxAppEntry *> *entries)
{
  NSMutableArray<TEAWDAAxAppEntry *> *regularEntries = [NSMutableArray array];
  BOOL springboardInActive = NO;
  id<FBXCAccessibilityElement> springboardAx = [FBXCAXClientProxy.sharedClient systemApplication];

  for (TEAWDAAxAppEntry *entry in entries) {
    if (TEAIsIgnoredHelperBundleId(entry.bundleId)) { continue; }
    if ([entry.bundleId isEqualToString:TEASpringBoardBundleId]) {
      springboardInActive = YES;
      if (entry.axElement != nil) { springboardAx = (id<FBXCAccessibilityElement>)entry.axElement; }
      continue;
    }
    [regularEntries addObject:entry];
  }

  TEAWDAAxAppEntry *currentForeground = nil;
  TEAWDAAxAppEntry *fallbackRegular = nil;
  TEAWDAAxAppEntry *lastFg = TEAReadLastForeground();
  NSString *checkedBundleId = nil;

  if (lastFg != nil) {
    for (TEAWDAAxAppEntry *entry in regularEntries) {
      if ([entry.bundleId isEqualToString:lastFg.bundleId]) {
        fallbackRegular = entry;
        checkedBundleId = lastFg.bundleId;
        XCUIApplication *monitored = entry.pid > 0
          ? [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:entry.pid]
          : [[XCUIApplication alloc] initWithBundleIdentifier:entry.bundleId];
        if (monitored.state == XCUIApplicationStateRunningForeground) {
          currentForeground = entry;
        }
        break;
      }
    }
  }
  if (fallbackRegular == nil && regularEntries.count > 0) {
    fallbackRegular = regularEntries.firstObject;
  }
  if (currentForeground == nil) {
    for (TEAWDAAxAppEntry *entry in regularEntries) {
      if ([entry.bundleId isEqualToString:checkedBundleId]) { continue; }
      XCUIApplication *monitored = entry.pid > 0
        ? [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:entry.pid]
        : [[XCUIApplication alloc] initWithBundleIdentifier:entry.bundleId];
      if (monitored.state == XCUIApplicationStateRunningForeground) {
        currentForeground = entry;
        break;
      }
    }
  }

  // Mirrors WDA `FBSession.m:360-362`: when iOS 26 demotes/drops the underlying app from
  // `FocusedApplications` during a SpringBoard TCC alert, inspect `TEALastForegroundEntry` directly.
  if (currentForeground == nil && lastFg != nil && ![lastFg.bundleId isEqualToString:checkedBundleId]) {
    XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:lastFg.bundleId];
    XCUIApplicationState lastState = app.state;
    pid_t queriedPid = (pid_t)app.processID;
    pid_t effectivePid = queriedPid > 0 ? queriedPid : lastFg.pid;
    id<FBXCAccessibilityElement> effectiveAx = nil;
    if (lastState >= XCUIApplicationStateRunningBackgroundSuspended) {
      effectiveAx = app.accessibilityElement;
      if (effectiveAx == nil && effectivePid > 0) {
        effectiveAx = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:effectivePid].accessibilityElement;
      }
      if (effectiveAx == nil && (queriedPid <= 0 || queriedPid == lastFg.pid)) {
        effectiveAx = (id<FBXCAccessibilityElement>)lastFg.axElement;
      }
    }
    if (effectivePid <= 0 && effectiveAx != nil) { effectivePid = effectiveAx.processIdentifier; }

    if (lastState == XCUIApplicationStateRunningForeground && effectiveAx != nil) {
      currentForeground = [[TEAWDAAxAppEntry alloc] initWithBundleId:lastFg.bundleId pid:effectivePid axElement:effectiveAx];
    } else if ((lastState == XCUIApplicationStateRunningBackground ||
                lastState == XCUIApplicationStateRunningBackgroundSuspended) && effectiveAx != nil) {
      if (fallbackRegular == nil) {
        fallbackRegular = [[TEAWDAAxAppEntry alloc] initWithBundleId:lastFg.bundleId pid:effectivePid axElement:effectiveAx];
      }
    } else if (lastState == XCUIApplicationStateNotRunning) {
      TEARecordLastForeground(nil, 0, nil);
    }
  }

  if (currentForeground != nil) {
    TEARecordLastForeground(currentForeground.bundleId, currentForeground.pid, (id<FBXCAccessibilityElement>)currentForeground.axElement);
  } else if (springboardAx != nil) {
    XCUIApplication *sbApp = [XCUIApplication fb_systemApplication];
    if (springboardInActive || sbApp.state == XCUIApplicationStateRunningForeground) {
      currentForeground = [[TEAWDAAxAppEntry alloc] initWithBundleId:TEASpringBoardBundleId
                                                                 pid:springboardAx.processIdentifier
                                                           axElement:springboardAx];
    }
  }
  return [[TEAWDAForegroundResolution alloc] initWithActiveApp:currentForeground fallbackRegularApp:fallbackRegular];
}

#pragma mark - TEAWDABridge

@implementation TEAWDABridge

+ (void)configureWithSnapshotMaxDepth:(NSInteger)maxDepth
                  snapshotMaxChildren:(NSInteger)maxChildren
{
  int clampedDepth = (int)MIN((NSInteger)62, MAX((NSInteger)1, maxDepth));
  int clampedChildren = (int)MAX((NSInteger)1, maxChildren);

  FBConfiguration *config = FBConfiguration.sharedInstance;
  config.waitForIdleTimeout = 0.0;
  config.animationCoolOffTimeout = 0.0;
  config.accessibilityDeadline = TEAStartupAccessibilityDeadlineSec;
  config.snapshotMaxDepth = clampedDepth;
  config.snapshotMaxChildren = clampedChildren;
  config.maxTypingFrequency = TEADefaultMaxTypingFrequency;
  config.shouldUseCompactResponses = YES;
  [config disableRemoteQueryEvaluation];
  [config disableApplicationUIInterruptionsHandling];
  [config disableScreenshots];
  [config disableScreenRecordings];
  [[NSUserDefaults standardUserDefaults] setBool:YES forKey:@"DisableDiagnosticScreenshots"];
  FBSetCustomParameterForElementSnapshot(@"maxArrayCount", @(clampedChildren));

  // Set process-wide AXTimeout ONCE at startup (WDA itself has 0 per-call `withAXTimeout:` sites;
  // per-call wrappers add 2 synchronous IPCs + recursive lock overhead and wedge the serial AX channel).
  id axClient = [XCUIDevice.sharedDevice accessibilityInterface];
  if ([axClient respondsToSelector:@selector(_setAXTimeout:error:)]) {
    NSError *axErr = nil;
    [(XCAXClient_iOS *)axClient _setAXTimeout:TEAStartupAXTimeoutSec error:&axErr];
  }
}

+ (BOOL)isScreenLocked
{
  return [XCUIDevice sharedDevice].fb_isScreenLocked || !UIApplication.sharedApplication.isProtectedDataAvailable;
}

+ (nullable TEAWDADisplayMetrics *)displayMetricsWithKnownSnapshotSize:(CGSize)knownSnapshotSize
                                                             activePid:(pid_t)activePid
                                                                 error:(NSError * _Nullable * _Nullable)error
{
  NSError *screenError = nil;
  XCUIScreen *screen = [FBScreen currentScreenWithError:&screenError];
  double scale = screen.scale;
  CGRect rawBoundsPx = screen.bounds;
  if (screen == nil || !isfinite(scale) || scale <= 0.0 ||
      !isfinite(rawBoundsPx.size.width) || !isfinite(rawBoundsPx.size.height) ||
      rawBoundsPx.size.width <= 1.0 || rawBoundsPx.size.height <= 1.0) {
    if (error != NULL) {
      *error = screenError ?: TEAMakeWDAError(@"DisplayMetricsUnavailable", NO, @"XCUIScreen returned invalid display bounds or scale.");
    }
    return nil;
  }

  BOOL hasValidNonSquareSnapshot =
    isfinite(knownSnapshotSize.width) && isfinite(knownSnapshotSize.height) &&
    knownSnapshotSize.width > 1.0 && knownSnapshotSize.height > 1.0 &&
    fabs(knownSnapshotSize.width - knownSnapshotSize.height) > 0.5;

  pid_t resolvedPid = activePid > 0 ? activePid : TEAReadLastForeground().pid;
  UIInterfaceOrientation reportedOrientation = TEAQueryInterfaceOrientationForPID(resolvedPid);

  if (reportedOrientation == UIInterfaceOrientationUnknown) {
    id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
    pid_t sbPid = sysAx != nil ? sysAx.processIdentifier : 0;
    if (sbPid > 0 && sbPid != resolvedPid) {
      UIInterfaceOrientation sbOrientation = TEAQueryInterfaceOrientationForPID(sbPid);
      if (sbOrientation != UIInterfaceOrientationUnknown) {
        BOOL conflicts = hasValidNonSquareSnapshot &&
          ((knownSnapshotSize.width > knownSnapshotSize.height) != UIInterfaceOrientationIsLandscape(sbOrientation));
        if (!conflicts) { reportedOrientation = sbOrientation; }
      }
    }
  }

  UIInterfaceOrientation layoutOrientation = reportedOrientation;
  if (layoutOrientation == UIInterfaceOrientationUnknown) {
    layoutOrientation = (hasValidNonSquareSnapshot && knownSnapshotSize.width > knownSnapshotSize.height)
      ? UIInterfaceOrientationLandscapeRight
      : UIInterfaceOrientationPortrait;
  }

  CGSize logicalSize = CGSizeMake(rawBoundsPx.size.width / scale, rawBoundsPx.size.height / scale);
  if (UIInterfaceOrientationIsPortrait(layoutOrientation) && logicalSize.width > logicalSize.height) {
    logicalSize = CGSizeMake(logicalSize.height, logicalSize.width);
  }
  logicalSize = FBAdjustDimensionsForApplication(logicalSize, layoutOrientation);

  CGFloat shortPx = MIN(rawBoundsPx.size.width, rawBoundsPx.size.height);
  CGFloat longPx = MAX(rawBoundsPx.size.width, rawBoundsPx.size.height);
  BOOL isLandscape = UIInterfaceOrientationIsLandscape(layoutOrientation);
  return [[TEAWDADisplayMetrics alloc] initWithWidthPt:logicalSize.width
                                              heightPt:logicalSize.height
                                                 scale:scale
                                               widthPx:(NSInteger)llround(isLandscape ? longPx : shortPx)
                                              heightPx:(NSInteger)llround(isLandscape ? shortPx : longPx)
                                  interfaceOrientation:(NSInteger)reportedOrientation];
}

+ (NSString *)shortElementTypeName:(XCUIElementType)elementType
{
  return [FBElementTypeTransformer shortStringWithElementType:elementType];
}

+ (TEAWDAForegroundResolution *)resolveForegroundApp
{
  return TEAResolveForegroundFromEntries(TEAResolveActiveAxEntries());
}

+ (nullable NSString *)foregroundBundleId
{
  TEAWDAForegroundResolution *res = [self resolveForegroundApp];
  if ([res.activeApp.bundleId isEqualToString:TEASpringBoardBundleId] && res.fallbackRegularApp != nil) {
    if (TEASpringBoardHasBlockingAlert()) {
      return res.fallbackRegularApp.bundleId;
    }
    TEARecordLastForeground(nil, 0, nil);
  }
  return res.activeApp.bundleId;
}

+ (BOOL)checkAccessibilityReadinessForTargetBundleId:(nullable NSString *)targetBundleId
                                         outBundleId:(NSString * _Nullable * _Nullable)outBundleId
                                           outDetail:(NSString * _Nullable * _Nullable)outDetail
{
  if (outBundleId != NULL) { *outBundleId = nil; }
  if (outDetail != NULL) { *outDetail = nil; }

  NSString *trimmedTarget = [targetBundleId stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (trimmedTarget.length == 0) { trimmedTarget = nil; }

  NSArray<TEAWDAAxAppEntry *> *entries = TEAResolveActiveAxEntries();
  TEAWDAForegroundResolution *res = TEAResolveForegroundFromEntries(entries);
  TEAWDAAxAppEntry *active = res.activeApp;

  if (trimmedTarget != nil) {
    if ([trimmedTarget isEqualToString:TEASpringBoardBundleId]) {
      id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
      BOOL ready = (sysAx != nil);
      if (outBundleId != NULL) { *outBundleId = ready ? TEASpringBoardBundleId : active.bundleId; }
      if (!ready && outDetail != NULL) { *outDetail = @"SpringBoard accessibility element is unavailable."; }
      return ready;
    }

    pid_t targetPid = 0;
    id<FBXCAccessibilityElement> targetAx = nil;
    for (TEAWDAAxAppEntry *entry in entries) {
      if ([entry.bundleId isEqualToString:trimmedTarget]) {
        targetPid = entry.pid;
        targetAx = (id<FBXCAccessibilityElement>)entry.axElement;
        break;
      }
    }
    BOOL isForeground = [active.bundleId isEqualToString:trimmedTarget];
    if (isForeground && targetAx == nil) {
      targetAx = (id<FBXCAccessibilityElement>)active.axElement;
      if (targetPid <= 0) { targetPid = active.pid; }
    }
    if (!isForeground || targetAx == nil) {
      XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:trimmedTarget];
      XCUIApplicationState st = app.state;
      if (targetPid <= 0) { targetPid = (pid_t)app.processID; }
      if (targetAx == nil && st >= XCUIApplicationStateRunningBackgroundSuspended) {
        targetAx = app.accessibilityElement ?: (targetPid > 0 ? [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:targetPid].accessibilityElement : nil);
      }
      if (!isForeground) {
        BOOL overlayOverTarget = [active.bundleId isEqualToString:TEASpringBoardBundleId] &&
          [res.fallbackRegularApp.bundleId isEqualToString:trimmedTarget] &&
          TEASpringBoardHasBlockingAlert();
        isForeground = (st == XCUIApplicationStateRunningForeground) ||
          ((st == XCUIApplicationStateRunningBackground || st == XCUIApplicationStateRunningBackgroundSuspended) && overlayOverTarget);
      }
    }
    if (targetPid <= 0 && targetAx != nil) { targetPid = targetAx.processIdentifier; }

    if (!isForeground) {
      if (outBundleId != NULL) { *outBundleId = active.bundleId; }
      if (outDetail != NULL) {
        NSString *fgNote = active.bundleId != nil ? [NSString stringWithFormat:@" (current foreground: %@)", active.bundleId] : @"";
        *outDetail = [NSString stringWithFormat:@"Waiting for target app '%@' to finish launching and enter foreground%@.", trimmedTarget, fgNote];
      }
      return NO;
    }
    if (outBundleId != NULL) { *outBundleId = trimmedTarget; }
    if (targetAx == nil) {
      if (outDetail != NULL) {
        *outDetail = [NSString stringWithFormat:@"Target app '%@' is starting up and has not registered with the accessibility server yet.", trimmedTarget];
      }
      return NO;
    }
    BOOL ready = TEACheckEventLoopIdle(targetPid, trimmedTarget, TEAReadinessIdleCheckTimeoutSec, outDetail);
    if (ready && targetPid > 0) {
      TEARecordLastForeground(trimmedTarget, targetPid, targetAx);
    }
    return ready;
  }

  if (active == nil || active.axElement == nil) {
    if (outDetail != NULL) { *outDetail = @"No foreground application is currently reporting accessibility readiness."; }
    return NO;
  }
  if (outBundleId != NULL) { *outBundleId = active.bundleId; }
  return TEACheckEventLoopIdle(active.pid, active.bundleId, TEAReadinessIdleCheckTimeoutSec, outDetail);
}

+ (BOOL)checkResponsiveForPid:(pid_t)pid
                     bundleId:(NSString *)bundleId
                      timeout:(NSTimeInterval)timeout
                       detail:(NSString * _Nullable * _Nullable)outDetail
{
  return TEACheckEventLoopIdle(pid, bundleId, timeout, outDetail);
}

+ (void)recordForegroundBundleId:(NSString *)bundleId pid:(pid_t)pid axElement:(nullable id)axElement
{
  TEARecordLastForeground(bundleId, pid, (id<FBXCAccessibilityElement>)axElement);
}

+ (void)clearLastForeground
{
  TEARecordLastForeground(nil, 0, nil);
}

+ (BOOL)isSpringBoardCoveringCenterWithPortraitWidthPt:(double)portraitWidthPt
                                      portraitHeightPt:(double)portraitHeightPt
{
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  pid_t sbPid = sysAx != nil ? sysAx.processIdentifier : 0;
  if (sbPid <= 0) { return NO; }

  CGFloat portraitW = 0.0, portraitH = 0.0;
  if (isfinite(portraitWidthPt) && isfinite(portraitHeightPt) && portraitWidthPt > 1.0 && portraitHeightPt > 1.0) {
    portraitW = (CGFloat)MIN(portraitWidthPt, portraitHeightPt);
    portraitH = (CGFloat)MAX(portraitWidthPt, portraitHeightPt);
  } else {
    XCUIScreen *screen = [FBScreen currentScreenWithError:nil];
    double scale = screen.scale;
    CGRect boundsPx = screen.bounds;
    if (screen == nil || !isfinite(scale) || scale <= 0.0 || boundsPx.size.width <= 1.0 || boundsPx.size.height <= 1.0) {
      return NO;
    }
    portraitW = MIN(boundsPx.size.width, boundsPx.size.height) / (CGFloat)scale;
    portraitH = MAX(boundsPx.size.width, boundsPx.size.height) / (CGFloat)scale;
  }
  id<FBXCAccessibilityElement> hit = nil;
  @try {
    hit = [FBActiveAppDetectionPoint axElementWithPoint:CGPointMake(portraitW * (CGFloat)0.5, portraitH * (CGFloat)0.5)];
  } @catch (NSException *_) {
    return NO;
  }
  return hit != nil && hit.processIdentifier == sbPid;
}

+ (NSArray<NSString *> *)springBoardNotificationBannerTexts
{
  NSMutableArray<NSString *> *texts = [NSMutableArray array];
  @try {
    // Matches WDA `FBSession.m:369` targeted notification banner predicate (~26 ms vs 59 ms full SpringBoard tree).
    NSPredicate *pred = [NSPredicate predicateWithFormat:@"identifier == %@ OR identifier == %@",
                         @"NotificationShortLookView", @"NCNotificationShortLookView"];
    NSArray<XCUIElement *> *matches = [[[XCUIApplication.fb_systemApplication descendantsMatchingType:XCUIElementTypeAny]
                                        matchingPredicate:pred] allElementsBoundByIndex];
    for (XCUIElement *banner in matches) {
      NSString *label = [banner.label stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
      if (label.length == 0) {
        NSMutableArray<NSString *> *parts = [NSMutableArray array];
        for (XCUIElement *st in [banner.staticTexts allElementsBoundByIndex]) {
          NSString *s = [st.label stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
          if (s.length > 0 && ![parts.lastObject isEqualToString:s]) { [parts addObject:s]; }
        }
        label = [parts componentsJoinedByString:@" "];
      }
      if (label.length > 0 && ![texts containsObject:label]) {
        [texts addObject:label];
      }
    }
  } @catch (NSException *_) {
  }
  return texts.copy;
}

+ (nullable id<XCUIElementSnapshot>)captureSnapshotForAxElement:(id)axElement
                                                       bundleId:(NSString *)bundleId
                                                          error:(NSError * _Nullable * _Nullable)error
{
  BOOL isSpringBoard = [bundleId isEqualToString:TEASpringBoardBundleId];
  if (axElement == nil) {
    if (error != NULL) {
      *error = isSpringBoard
        ? TEAMakeWDAError(@"SpringBoardUnavailable", NO, @"SpringBoard accessibility element is unavailable.")
        : TEAMakeWDAError(@"ElementNotActive", NO, [NSString stringWithFormat:@"Could not locate an active accessibility element for '%@'.", bundleId]);
    }
    return nil;
  }

  NSError *snapError = nil;
  id<FBXCElementSnapshot> snapshot = [FBXCAXClientProxy.sharedClient snapshotForElement:(id<FBXCAccessibilityElement>)axElement
                                                                             attributes:FBStandardAttributeNames()
                                                                                inDepth:YES
                                                                                  error:&snapError];
  if (snapshot != nil) {
    return (id<XCUIElementSnapshot>)snapshot;
  }
  if (error != NULL) {
    *error = snapError ?: TEAMakeWDAError(
      isSpringBoard ? @"SpringBoardNil" : @"SnapshotNil",
      NO,
      [NSString stringWithFormat:@"Accessibility snapshot for '%@' returned nil.", bundleId]
    );
  }
  return nil;
}

+ (nullable id<XCUIElementSnapshot>)captureSpringBoardSnapshotWithError:(NSError * _Nullable * _Nullable)error
{
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  return [self captureSnapshotForAxElement:sysAx bundleId:TEASpringBoardBundleId error:error];
}

#pragma mark - Typed Snapshot Getters

+ (nullable id)axElementForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil || ![(NSObject *)snapshot respondsToSelector:@selector(accessibilityElement)]) { return nil; }
  return ((id<FBXCElementSnapshot>)snapshot).accessibilityElement;
}

+ (nullable NSString *)uidForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  id<FBXCAccessibilityElement> axEl = [self axElementForSnapshot:snapshot];
  if (axEl == nil) { return nil; }
  NSString *uid = [FBElementUtils uidWithAccessibilityElement:axEl];
  return uid.length > 0 ? uid : nil;
}

+ (pid_t)processIdentifierForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  id<FBXCAccessibilityElement> axEl = [self axElementForSnapshot:snapshot];
  return axEl != nil ? axEl.processIdentifier : 0;
}

+ (int64_t)windowContextIDForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil) { return 0; }
  NSObject *obj = (NSObject *)snapshot;
  if ([obj respondsToSelector:NSSelectorFromString(@"windowContextID")]) {
    id val = [obj valueForKey:@"windowContextID"];
    if ([val isKindOfClass:NSNumber.class]) {
      return (int64_t)[(NSNumber *)val unsignedIntValue];
    }
  }
  return 0;
}

+ (uint64_t)traitsForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil || ![(NSObject *)snapshot respondsToSelector:@selector(traits)]) { return 0; }
  return (uint64_t)((id<FBXCElementSnapshot>)snapshot).traits;
}

+ (BOOL)isMainWindowForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil || ![(NSObject *)snapshot respondsToSelector:@selector(isMainWindow)]) { return NO; }
  return ((id<FBXCElementSnapshot>)snapshot).isMainWindow;
}

+ (BOOL)hasKeyboardFocusForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil || ![(NSObject *)snapshot respondsToSelector:@selector(hasKeyboardFocus)]) { return NO; }
  return ((id<FBXCElementSnapshot>)snapshot).hasKeyboardFocus;
}

#pragma mark - Single-Element Live Probe & Error-Path Hit-Test

+ (nullable TEAWDAElementProbe *)probeAttributesForAxElement:(id)axElement
                                                       error:(NSError * _Nullable * _Nullable)error
{
  if (axElement == nil) { return [TEAWDAElementProbe invalidProbe]; }
  id<FBXCAccessibilityElement> fbAx = (id<FBXCAccessibilityElement>)axElement;
  NSError *attrError = nil;
  NSDictionary *attrs = [FBXCAXClientProxy.sharedClient attributesForElement:fbAx
                                                                  attributes:@[
    @"XC_kAXXCAttributeVisiblePoint",
    @"XC_kAXXCAttributeIsVisible",
    @"XC_kAXXCAttributeWindowContextId",
    @"XC_kAXXCAttributeFrame",
    @"XC_kAXXCAttributeIsValid",
  ]
                                                                       error:&attrError];
  if (attrs == nil) {
    if (TEAIsTimeoutError(attrError)) {
      if (error != NULL) { *error = attrError; }
      return nil;
    }
    return [TEAWDAElementProbe invalidProbe];
  }

  CGRect frame = CGRectZero;
  BOOL hasFrame = NO;
  id frameVal = attrs[@"XC_kAXXCAttributeFrame"];
  if ([frameVal isKindOfClass:NSValue.class]) {
    frame = [(NSValue *)frameVal CGRectValue];
    hasFrame = !CGRectIsNull(frame) && !CGRectIsInfinite(frame);
  } else if ([frameVal isKindOfClass:NSDictionary.class]) {
    hasFrame = CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)frameVal, &frame);
  }

  NSNumber *isValidNum = [attrs[@"XC_kAXXCAttributeIsValid"] isKindOfClass:NSNumber.class]
    ? attrs[@"XC_kAXXCAttributeIsValid"] : nil;
  BOOL isValid = (isValidNum != nil) ? isValidNum.boolValue : (hasFrame && frame.size.width > 0 && frame.size.height > 0);
  if (!isValid) { return [TEAWDAElementProbe invalidProbe]; }

  NSNumber *isVisibleNum = [attrs[@"XC_kAXXCAttributeIsVisible"] isKindOfClass:NSNumber.class]
    ? attrs[@"XC_kAXXCAttributeIsVisible"] : nil;

  CGPoint visiblePoint = CGPointZero;
  BOOL hasVisiblePoint = NO;
  id vpVal = attrs[@"XC_kAXXCAttributeVisiblePoint"];
  if ([vpVal isKindOfClass:NSValue.class]) {
    visiblePoint = [(NSValue *)vpVal CGPointValue];
    hasVisiblePoint = isfinite(visiblePoint.x) && isfinite(visiblePoint.y);
  } else if ([vpVal isKindOfClass:NSDictionary.class]) {
    hasVisiblePoint = CGPointMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)vpVal, &visiblePoint)
      && isfinite(visiblePoint.x) && isfinite(visiblePoint.y);
  }

  NSNumber *ctxNum = [attrs[@"XC_kAXXCAttributeWindowContextId"] isKindOfClass:NSNumber.class]
    ? attrs[@"XC_kAXXCAttributeWindowContextId"] : nil;
  int64_t windowContextID = ctxNum != nil ? (int64_t)ctxNum.unsignedIntValue : 0;

  return [[TEAWDAElementProbe alloc] initWithValid:YES
                                      hasIsVisible:(isVisibleNum != nil)
                                           visible:(isVisibleNum != nil ? isVisibleNum.boolValue : YES)
                                   hasVisiblePoint:hasVisiblePoint
                                      visiblePoint:visiblePoint
                                             frame:frame
                                               pid:fbAx.processIdentifier
                                   windowContextID:windowContextID];
}

+ (nullable TEAWDAHitTestResult *)hitTestAtPortraitPoint:(CGPoint)point
                                             expectedPid:(pid_t)expectedPid
{
  if (!isfinite(point.x) || !isfinite(point.y)) { return nil; }
  id<FBXCAccessibilityElement> hit = nil;
  @try {
    hit = [FBActiveAppDetectionPoint axElementWithPoint:point];
  } @catch (NSException *_) {
    return nil;
  }
  if (hit == nil || hit.processIdentifier <= 0) { return nil; }

  pid_t hitPid = hit.processIdentifier;
  int64_t windowContextID = 0;
  NSString *bundleId = nil;
  if (expectedPid <= 0 || hitPid == expectedPid) {
    NSDictionary *attrs = [FBXCAXClientProxy.sharedClient attributesForElement:hit
                                                                    attributes:@[@"XC_kAXXCAttributeWindowContextId"]
                                                                         error:nil];
    NSNumber *ctxNum = [attrs[@"XC_kAXXCAttributeWindowContextId"] isKindOfClass:NSNumber.class]
      ? attrs[@"XC_kAXXCAttributeWindowContextId"] : nil;
    if (ctxNum != nil) { windowContextID = (int64_t)ctxNum.unsignedIntValue; }
  } else {
    bundleId = TEAResolveBundleIdForPID(hitPid);
  }
  return [[TEAWDAHitTestResult alloc] initWithPid:hitPid windowContextID:windowContextID bundleId:bundleId];
}

#pragma mark - Input, Media & System Primitives

+ (BOOL)synthesizePointerGestureWithStartPoint:(CGPoint)startPoint
                                   hasEndPoint:(BOOL)hasEndPoint
                                      endPoint:(CGPoint)endPoint
                                 moveOffsetSec:(NSTimeInterval)moveOffsetSec
                                 liftOffsetSec:(NSTimeInterval)liftOffsetSec
                                          name:(NSString *)name
                                         error:(NSError * _Nullable * _Nullable)error
{
  XCPointerEventPath *path = [[XCPointerEventPath alloc] initForTouchAtPoint:startPoint offset:0.0];
  if (hasEndPoint && moveOffsetSec > 0.0) {
    [path moveToPoint:endPoint atOffset:moveOffsetSec];
  }
  [path liftUpAtOffset:MAX(0.01, liftOffsetSec)];

  long long displayID = [FBScreen displayID];
  NSString *eventName = name.length > 0 ? name : @"TEA Pointer Gesture";
  XCSynthesizedEventRecord *record = [XCSynthesizedEventRecord instancesRespondToSelector:@selector(initWithName:displayID:interfaceOrientation:)]
    ? [[XCSynthesizedEventRecord alloc] initWithName:eventName displayID:(unsigned long long)displayID interfaceOrientation:UIInterfaceOrientationPortrait]
    : [[XCSynthesizedEventRecord alloc] initWithName:eventName interfaceOrientation:UIInterfaceOrientationPortrait];
  [record addPointerEventPath:path];
  return [FBXCTestDaemonsProxy synthesizeEventWithRecord:record error:error];
}

+ (BOOL)typeText:(NSString *)text error:(NSError * _Nullable * _Nullable)error
{
  NSUInteger speed = FBConfiguration.sharedInstance.maxTypingFrequency;
  return FBTypeText(text, speed > 0 ? speed : TEADefaultMaxTypingFrequency, error);
}

+ (BOOL)pressHomeWithError:(NSError * _Nullable * _Nullable)error
{
  BOOL ok = NO;
  @try {
    ok = [[XCUIDevice sharedDevice] fb_pressButton:@"home" forDuration:nil error:error];
  } @catch (NSException *ex) {
    if (error != NULL) {
      *error = TEAMakeWDAError(@"HomePressFailed", NO, ex.reason ?: ex.name);
    }
    return NO;
  }
  if (ok) { TEARecordLastForeground(nil, 0, nil); }
  return ok;
}

typedef struct {
  BOOL valid;
  NSInteger orientation;
  NSInteger widthPx;
  NSInteger heightPx;
} TEAJpegProps;

static NSLock *TEAScreenshotLock(void)
{
  static NSLock *lock = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{ lock = [[NSLock alloc] init]; });
  return lock;
}

static TEAJpegProps TEAReadJpegProps(NSData *data)
{
  TEAJpegProps props = { NO, 1, 0, 0 };
  if (data.length < 2) { return props; }
  const uint8_t *b = (const uint8_t *)data.bytes;
  if (b[0] != 0xFF || b[1] != 0xD8) { return props; }

  CGImageSourceRef src = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
  if (src == NULL) { return props; }
  CFDictionaryRef dict = CGImageSourceCopyPropertiesAtIndex(src, 0, NULL);
  if (dict != NULL) {
    int orient = 1, w = 0, h = 0;
    CFTypeRef vO = CFDictionaryGetValue(dict, kCGImagePropertyOrientation);
    CFTypeRef vW = CFDictionaryGetValue(dict, kCGImagePropertyPixelWidth);
    CFTypeRef vH = CFDictionaryGetValue(dict, kCGImagePropertyPixelHeight);
    if (vO && CFGetTypeID(vO) == CFNumberGetTypeID()) { CFNumberGetValue((CFNumberRef)vO, kCFNumberIntType, &orient); }
    if (vW && CFGetTypeID(vW) == CFNumberGetTypeID()) { CFNumberGetValue((CFNumberRef)vW, kCFNumberIntType, &w); }
    if (vH && CFGetTypeID(vH) == CFNumberGetTypeID()) { CFNumberGetValue((CFNumberRef)vH, kCFNumberIntType, &h); }
    props.orientation = orient;
    props.widthPx = w > 0 ? w : 0;
    props.heightPx = h > 0 ? h : 0;
    props.valid = (props.widthPx > 0 && props.heightPx > 0);
    CFRelease(dict);
  }
  CFRelease(src);
  return props;
}

+ (nullable TEAWDACapturedJpeg *)captureJpegScreenshotWithQuality:(CGFloat)compressionQuality
                                                          timeout:(NSTimeInterval)timeout
                                                            error:(NSError * _Nullable * _Nullable)error
{
  CGFloat q = MIN((CGFloat)1.0, MAX((CGFloat)0.01, compressionQuality));
  NSTimeInterval effectiveTimeout = timeout > 0 ? timeout : 5.0;
  NSLock *lock = TEAScreenshotLock();
  [lock lock];
  TEAWDACapturedJpeg *captured = nil;
  NSError *localError = nil;
  @try {
    @autoreleasepool {
      XCUIScreen *screen = [FBScreen currentScreenWithError:&localError];
      if (screen != nil) {
        NSData *rawData = [FBScreenshot takeInOriginalResolutionWithScreenID:screen.displayID
                                                          compressionQuality:q
                                                                         uti:UTTypeJPEG
                                                                     timeout:effectiveTimeout
                                                                       error:&localError];
        if (rawData != nil) {
          TEAJpegProps props = TEAReadJpegProps(rawData);
          if (props.valid && props.orientation == 1) {
            captured = [[TEAWDACapturedJpeg alloc] initWithData:rawData widthPx:props.widthPx heightPx:props.heightPx];
          } else {
            // Bake rotated EXIF / non-JPEG image upright using public UIKit renderer (no FBImageProcessor MJPEG queue).
            UIImage *img = [UIImage imageWithData:rawData];
            if (img != nil && img.size.width > 0 && img.size.height > 0) {
              UIGraphicsImageRendererFormat *fmt = [UIGraphicsImageRendererFormat defaultFormat];
              fmt.scale = 1.0;
              fmt.opaque = YES;
              CGSize pxSize = CGSizeMake(round(img.size.width * img.scale), round(img.size.height * img.scale));
              UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:pxSize format:fmt];
              UIImage *upright = [renderer imageWithActions:^(UIGraphicsImageRendererContext *ctx) {
                [img drawInRect:CGRectMake(0, 0, pxSize.width, pxSize.height)];
              }];
              NSData *baked = UIImageJPEGRepresentation(upright, q);
              TEAJpegProps bakedProps = baked != nil ? TEAReadJpegProps(baked) : (TEAJpegProps){ NO, 1, 0, 0 };
              if (baked != nil && bakedProps.valid && bakedProps.orientation == 1) {
                captured = [[TEAWDACapturedJpeg alloc] initWithData:baked widthPx:bakedProps.widthPx heightPx:bakedProps.heightPx];
              }
            }
            if (captured == nil) {
              localError = TEAMakeWDAError(@"ImageProcessingFailed", NO, @"Failed to normalize JPEG screenshot orientation.");
            }
          }
        }
      }
    }
  } @finally {
    [lock unlock];
  }
  if (captured == nil && error != NULL) { *error = localError; }
  return captured;
}

+ (void)setClipboardText:(NSString *)text
{
  UIPasteboard.generalPasteboard.string = text;
}

+ (BOOL)openUrl:(NSString *)url error:(NSError * _Nullable * _Nullable)error
{
  BOOL ok = [[XCUIDevice sharedDevice] fb_openUrl:url error:error];
  if (ok) { TEARecordLastForeground(nil, 0, nil); }
  return ok;
}

+ (BOOL)terminateApplicationWithBundleId:(NSString *)bundleId
                                   error:(NSError * _Nullable * _Nullable)error
{
  TEAWDAAxAppEntry *lastFg = TEAReadLastForeground();
  if ([lastFg.bundleId isEqualToString:bundleId]) {
    TEARecordLastForeground(nil, 0, nil);
  }
  @try {
    XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:bundleId];
    if (!app.running) {
      return YES;
    }
    [app terminate];
    return YES;
  } @catch (NSException *exception) {
    if (error != NULL) {
      NSString *reason = exception.reason.length > 0 ? exception.reason : exception.name;
      *error = TEAMakeWDAError(@"TerminateFailed", NO, [NSString stringWithFormat:@"Failed to terminate application '%@': %@", bundleId, reason]);
    }
    return NO;
  }
}

@end

#pragma mark - TEAWDAHttpServer

@interface TEAWDAHttpServer ()
@property (nonatomic, strong) FBHTTPServer *server;
@end

@implementation TEAWDAHttpServer

- (instancetype)initWithPort:(uint16_t)port
{
  if ((self = [super init])) {
    _port = port;
    _server = [[FBHTTPServer alloc] init];
    [_server setInterface:@"127.0.0.1"];
    _server.port = port;
    [_server setRouteQueue:dispatch_get_main_queue()];
  }
  return self;
}

- (BOOL)isRunning { return self.server.isRunning; }

+ (void)applyResponse:(TEAWDAHttpResponse *)teaResponse toRouteResponse:(RouteResponse *)routeResponse
{
  routeResponse.statusCode = (HTTPStatusCode)teaResponse.statusCode;
  if (teaResponse.contentType.length > 0) {
    [routeResponse setHeader:@"Content-Type" value:teaResponse.contentType];
  }
  [teaResponse.extraHeaders enumerateKeysAndObjectsUsingBlock:^(NSString *field, NSString *value, BOOL *stop) {
    [routeResponse setHeader:field value:value];
  }];
  [routeResponse respondWithData:teaResponse.body ?: [NSData data]];
}

- (void)registerMethod:(NSString *)method
                  path:(NSString *)path
            standalone:(BOOL)standalone
               handler:(TEAWDAHttpRouteHandler)handler
{
  NSString *upperMethod = method.uppercaseString;
  NSString *registeredPath = [path copy];
  TEAWDAHttpRouteHandler handlerCopy = [handler copy];
  [self.server handleMethod:upperMethod withPath:registeredPath standalone:standalone
                      block:^(RouteRequest *routeRequest, RouteResponse *routeResponse) {
    NSString *resolvedPath = routeRequest.url.path.length > 0 ? routeRequest.url.path : registeredPath;
    TEAWDAHttpRequest *req = [[TEAWDAHttpRequest alloc] initWithMethod:upperMethod
                                                                  path:resolvedPath
                                                           queryParams:routeRequest.params ?: @{}
                                                                  body:routeRequest.body ?: [NSData data]];
    [TEAWDAHttpServer applyResponse:handlerCopy(req) toRouteResponse:routeResponse];
  }];
}

- (void)registerUnknownRouteHandler:(TEAWDAHttpRouteHandler)handler
{
  TEAWDAHttpRouteHandler handlerCopy = [handler copy];
  for (NSString *method in @[@"GET", @"POST", @"PUT", @"DELETE", @"PATCH", @"HEAD", @"OPTIONS"]) {
    [self.server handleMethod:method withPath:@"/*" standalone:YES
                        block:^(RouteRequest *routeRequest, RouteResponse *routeResponse) {
      NSString *wildcard = routeRequest.params[@"wildcards"];
      NSString *resolvedPath = routeRequest.url.path;
      if (resolvedPath.length == 0 || ([resolvedPath isEqualToString:@"/"] && wildcard.length > 0)) {
        resolvedPath = [NSString stringWithFormat:@"/%@", wildcard ?: @""];
      }
      NSMutableDictionary<NSString *, NSString *> *queryParams =
        [routeRequest.params mutableCopy] ?: [NSMutableDictionary dictionary];
      [queryParams removeObjectForKey:@"wildcards"];
      TEAWDAHttpRequest *req = [[TEAWDAHttpRequest alloc] initWithMethod:method
                                                                    path:resolvedPath
                                                             queryParams:queryParams.copy
                                                                    body:routeRequest.body ?: [NSData data]];
      [TEAWDAHttpServer applyResponse:handlerCopy(req) toRouteResponse:routeResponse];
    }];
  }
}

- (BOOL)startWithError:(NSError * _Nullable * _Nullable)error
{
  if (self.port == 0) {
    if (error != NULL) { *error = TEAMakeWDAError(@"InvalidPort", NO, @"Invalid loopback HTTP port: 0"); }
    return NO;
  }
  return [self.server start:error];
}

- (void)stop
{
  if (self.server.isRunning) { [self.server stop:NO]; }
}

@end
