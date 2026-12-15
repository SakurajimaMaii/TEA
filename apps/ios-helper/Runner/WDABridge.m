#import "WDABridge.h"

#import <ImageIO/ImageIO.h>
#import <UIKit/UIKit.h>
@import UniformTypeIdentifiers;

#import "FBActiveAppDetectionPoint.h"
#import "FBConfiguration.h"
#import "FBElementTypeTransformer.h"
#import "FBElementUtils.h"
#import "FBHTTPServer.h"
#import "FBImageProcessor.h"
#import "FBMathUtils.h"
#import "FBPasteboard.h"
#import "FBScreen.h"
#import "FBScreenshot.h"
#import "FBXCAXClientProxy.h"
#import "FBXCAccessibilityElement.h"
#import "FBXCElementSnapshot.h"
#import "FBXCTestDaemonsProxy.h"
#import "XCAXClient_iOS+FBSnapshotReqParams.h"
#import "XCPointerEventPath.h"
#import "XCSynthesizedEventRecord.h"
#import "XCTestPrivateSymbols.h"
#import "XCUIApplication.h"
#import "XCUIApplication+FBAlert.h"
#import "XCUIApplication+FBHelpers.h"
#import "XCUIApplication+FBTouchAction.h"
#import "XCUIDevice.h"
#import "XCUIDevice+FBHelpers.h"
#import "XCUIElement.h"
#import "XCUIElement+FBTyping.h"
#import "XCUIScreen.h"

static NSString *const TEASpringBoardBundleId = @"com.apple.springboard";
static NSString *const TEAContactsAlertBundleId = @"com.apple.ContactsUI.LimitedAccessPromptView";
static NSString *const TEAWDAErrorDomain = @"dev.tea.helper.wda";
static NSString *const TEAWDAErrorNameKey = @"TEAWDAErrorName";
static NSString *const TEAWDAErrorIsTimeoutKey = @"TEAWDAErrorIsTimeout";

static const NSTimeInterval TEAReadinessProbeTimeoutSec = 0.35;
static const NSTimeInterval TEAAppStateLookupTimeoutSec = 0.5;
static const NSTimeInterval TEAActiveApplicationsTimeoutSec = 2.0;
static const NSTimeInterval TEASpringBoardAlertCheckTimeoutSec = 1.5;
static const NSTimeInterval TEAHitTestAttributeTimeoutSec = 0.35;
static const NSUInteger TEADefaultTypingSpeed = 30;

typedef NS_ENUM(NSInteger, TEAAXProbeStatus) {
  TEAAXProbeStatusReady = 0,
  TEAAXProbeStatusServerNotFound = 1,
  TEAAXProbeStatusTimeout = 2,
  TEAAXProbeStatusOtherError = 3,
};

#pragma mark - Value Objects

@implementation TEAWDADisplayMetrics
- (instancetype)initWithWidthPt:(double)widthPt
                       heightPt:(double)heightPt
                          scale:(double)scale
                        widthPx:(NSInteger)widthPx
                       heightPx:(NSInteger)heightPx
           interfaceOrientation:(NSInteger)interfaceOrientation
{
  if ((self = [super init])) {
    _widthPt = widthPt;
    _heightPt = heightPt;
    _scale = scale;
    _widthPx = widthPx;
    _heightPx = heightPx;
    _interfaceOrientation = interfaceOrientation;
  }
  return self;
}
@end

@implementation TEAWDAHitTestResult
- (instancetype)initWithPid:(pid_t)pid
            windowContextID:(int64_t)windowContextID
                   bundleId:(nullable NSString *)bundleId
{
  if ((self = [super init])) {
    _pid = pid;
    _windowContextID = windowContextID;
    _bundleId = [bundleId copy];
  }
  return self;
}
@end

@implementation TEAWDAAxAppEntry
- (instancetype)initWithBundleId:(NSString *)bundleId pid:(pid_t)pid axElement:(id)axElement
{
  if ((self = [super init])) {
    _bundleId = [bundleId copy];
    _pid = pid;
    _axElement = axElement;
  }
  return self;
}
@end

@implementation TEAWDASnapshotContextResolution
- (instancetype)initWithReady:(BOOL)ready
               activeBundleId:(nullable NSString *)activeBundleId
                    activePid:(pid_t)activePid
              activeAxElement:(nullable id)activeAxElement
                       detail:(nullable NSString *)detail
         externalAlertEntries:(NSArray<TEAWDAAxAppEntry *> *)externalAlertEntries
           fallbackRegularApp:(nullable TEAWDAAxAppEntry *)fallbackRegularApp
{
  if ((self = [super init])) {
    _ready = ready;
    _activeBundleId = [activeBundleId copy];
    _activePid = activePid;
    _activeAxElement = activeAxElement;
    _detail = [detail copy];
    _externalAlertEntries = [externalAlertEntries copy];
    _fallbackRegularApp = fallbackRegularApp;
  }
  return self;
}
@end

@implementation TEAWDAReadinessResult
- (instancetype)initWithReady:(BOOL)ready
               activeBundleId:(nullable NSString *)activeBundleId
                       detail:(nullable NSString *)detail
{
  if ((self = [super init])) {
    _ready = ready;
    _activeBundleId = [activeBundleId copy];
    _detail = [detail copy];
  }
  return self;
}
@end

@implementation TEAWDACapturedJpeg
- (instancetype)initWithData:(NSData *)data
                     widthPx:(NSInteger)widthPx
                    heightPx:(NSInteger)heightPx
{
  if ((self = [super init])) {
    _data = [data copy];
    _widthPx = widthPx;
    _heightPx = heightPx;
  }
  return self;
}
@end

@implementation TEAWDAHttpRequest
- (instancetype)initWithMethod:(NSString *)method
                          path:(NSString *)path
                   queryParams:(NSDictionary<NSString *, NSString *> *)queryParams
                          body:(NSData *)body
{
  if ((self = [super init])) {
    _method = [method copy];
    _path = [path copy];
    _queryParams = [queryParams copy];
    _body = [body copy];
  }
  return self;
}
@end

@implementation TEAWDAHttpResponse
- (instancetype)initWithStatusCode:(NSInteger)statusCode
                       contentType:(NSString *)contentType
                      extraHeaders:(NSDictionary<NSString *, NSString *> *)extraHeaders
                              body:(NSData *)body
{
  if ((self = [super init])) {
    _statusCode = statusCode;
    _contentType = [contentType copy];
    _extraHeaders = [extraHeaders copy];
    _body = [body copy];
  }
  return self;
}
@end

#pragma mark - Session Caches

static NSLock *TEACacheLock(void)
{
  static NSLock *lock = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{ lock = [[NSLock alloc] init]; });
  return lock;
}

static NSMutableDictionary<NSNumber *, NSString *> *TEAReadyPIDCache(void)
{
  static NSMutableDictionary<NSNumber *, NSString *> *cache = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{ cache = [NSMutableDictionary dictionary]; });
  return cache;
}

static NSMutableDictionary<NSNumber *, NSString *> *TEABundleIdByPIDCache(void)
{
  static NSMutableDictionary<NSNumber *, NSString *> *cache = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{ cache = [NSMutableDictionary dictionary]; });
  return cache;
}

static TEAWDAAxAppEntry * _Nullable TEALastForegroundEntry = nil;

static void TEAEvictBundleIdFromDictLocked(NSMutableDictionary<NSNumber *, NSString *> *dict, NSString *bundleId)
{
  NSMutableArray<NSNumber *> *keys = [NSMutableArray array];
  [dict enumerateKeysAndObjectsUsingBlock:^(NSNumber *key, NSString *val, BOOL *stop) {
    if ([val isEqualToString:bundleId]) {
      [keys addObject:key];
    }
  }];
  [dict removeObjectsForKeys:keys];
}

static BOOL TEAIsPIDCachedReady(pid_t pid, NSString *bundleId)
{
  if (pid <= 0 || bundleId.length == 0) { return NO; }
  NSLock *lock = TEACacheLock();
  [lock lock];
  BOOL ready = [TEAReadyPIDCache()[@(pid)] isEqualToString:bundleId];
  [lock unlock];
  return ready;
}

static void TEAMarkPIDReady(pid_t pid, NSString *bundleId)
{
  if (pid <= 0 || bundleId.length == 0) { return; }
  NSLock *lock = TEACacheLock();
  [lock lock];
  TEAReadyPIDCache()[@(pid)] = [bundleId copy];
  [lock unlock];
}

static void TEAEvictReadyCacheForBundleId(NSString *bundleId)
{
  if (bundleId.length == 0) { return; }
  NSLock *lock = TEACacheLock();
  [lock lock];
  TEAEvictBundleIdFromDictLocked(TEAReadyPIDCache(), bundleId);
  [lock unlock];
}

static void TEAEvictSessionCachesForBundleId(NSString *bundleId)
{
  if (bundleId.length == 0) { return; }
  NSLock *lock = TEACacheLock();
  [lock lock];
  TEAEvictBundleIdFromDictLocked(TEAReadyPIDCache(), bundleId);
  TEAEvictBundleIdFromDictLocked(TEABundleIdByPIDCache(), bundleId);
  if ([TEALastForegroundEntry.bundleId isEqualToString:bundleId]) {
    TEALastForegroundEntry = nil;
  }
  [lock unlock];
}

static TEAWDAAxAppEntry * _Nullable TEAReadLastForeground(void)
{
  NSLock *lock = TEACacheLock();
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
  NSLock *lock = TEACacheLock();
  [lock lock];
  if (bundleId.length > 0 && pid > 0) {
    id resolvedAx = axElement;
    if (resolvedAx == nil &&
        TEALastForegroundEntry.pid == pid &&
        [TEALastForegroundEntry.bundleId isEqualToString:bundleId])
    {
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

#pragma mark - Error & Filter Helpers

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

static BOOL TEAErrorMatchesSubstring(NSError * _Nullable err, NSArray<NSString *> *needles)
{
  NSError *current = err;
  for (NSUInteger depth = 0; current != nil && depth < 8; depth++) {
    NSString *desc = current.localizedDescription;
    if (desc.length > 0) {
      for (NSString *needle in needles) {
        if ([desc rangeOfString:needle options:NSCaseInsensitiveSearch].location != NSNotFound) {
          return YES;
        }
      }
    }
    id underlying = current.userInfo[NSUnderlyingErrorKey];
    current = [underlying isKindOfClass:NSError.class] ? (NSError *)underlying : nil;
  }
  return NO;
}

static BOOL TEAErrorIsAXServerNotFound(NSError * _Nullable err)
{
  return TEAErrorMatchesSubstring(err, @[@"kAXErrorServerNotFound"]);
}

static BOOL TEAErrorIsAXTimeout(NSError * _Nullable err)
{
  return TEAErrorMatchesSubstring(err, @[@"kAXErrorIPCTimeout", @"ipc timeout", @"timed out"]);
}

static NSString *TEAFormatReadinessProbeFailureDetail(
  BOOL isExplicitTarget,
  NSString *bundleId,
  TEAAXProbeStatus status,
  NSError * _Nullable error
)
{
  NSString *subject = isExplicitTarget ? @"Target app" : @"Foreground app";
  switch (status) {
    case TEAAXProbeStatusServerNotFound:
      return [NSString stringWithFormat:@"%@ '%@' is starting up and has not registered with the accessibility server yet.", subject, bundleId];
    case TEAAXProbeStatusTimeout:
      return [NSString stringWithFormat:@"%@ '%@' accessibility probe timed out after %.2fs; app main thread is still busy starting up.", subject, bundleId, TEAReadinessProbeTimeoutSec];
    case TEAAXProbeStatusOtherError: {
      NSString *token = error.domain.length > 0
        ? [NSString stringWithFormat:@"%@#%ld", error.domain, (long)error.code]
        : @"AXProbeFailed";
      return [NSString stringWithFormat:@"%@ '%@' accessibility probe failed (%@).", subject, bundleId, token];
    }
    case TEAAXProbeStatusReady:
      return @"";
  }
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
      [lowered hasSuffix:@".xctrunner"])
  {
    return YES;
  }
  NSString *mainBundleId = NSBundle.mainBundle.bundleIdentifier.lowercaseString;
  return mainBundleId.length > 0 && [lowered isEqualToString:mainBundleId];
}

/// Scalar AX attributes for `SnapshotEngine.convertSnapshot` (WDA standard attributes +
/// cross-process offset). Never includes array- or element-valued attributes
/// (e.g. `XC_kAXXCAttributeMainWindow` returns an `XCAccessibilityElement`, which breaks
/// `XCElementSnapshot`'s `NSSecureCoding` allowlist over XPC; `testmanagerd` already
/// populates `XCElementSnapshot.isMainWindow` natively).
static NSArray<NSString *> *TEASnapshotAttributes(void)
{
  static NSArray<NSString *> *cachedAttributes = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    NSMutableOrderedSet<NSString *> *merged = [NSMutableOrderedSet orderedSet];
    for (id item in FBStandardAttributeNames()) {
      if ([item isKindOfClass:NSString.class]) { [merged addObject:(NSString *)item]; }
    }
    [merged addObjectsFromArray:@[
      FB_XCAXAVisibleFrameAttributeName,
      @"XC_kAXXCAttributeWindowContextId",
      @"XC_kAXXCAttributeIsRemoteElement",
    ]];
    Class snapshotClass = NSClassFromString(@"XCElementSnapshot");
    NSArray<NSString *> *resolved = merged.array.copy;
    if ([snapshotClass respondsToSelector:@selector(sanitizedElementSnapshotHierarchyAttributesForAttributes:isMacOS:)]) {
      NSArray<NSString *> *sanitized =
        [snapshotClass sanitizedElementSnapshotHierarchyAttributesForAttributes:merged.array isMacOS:NO];
      if (sanitized.count > 0) { resolved = sanitized; }
    }
    cachedAttributes = resolved.copy;
  });
  return cachedAttributes;
}

#pragma mark - Bounded WDA Queries

static XCUIApplicationState TEAQueryAppStateBounded(
  NSString *bundleId,
  pid_t * _Nullable outPid,
  id<FBXCAccessibilityElement> _Nullable * _Nullable outAx
)
{
  XCUIApplication *app = [[XCUIApplication alloc] initWithBundleIdentifier:bundleId];
  __block XCUIApplicationState state = XCUIApplicationStateUnknown;
  __block pid_t pid = 0;
  __block id<FBXCAccessibilityElement> ax = nil;
  [FBXCAXClientProxy withApplicationStateTimeout:TEAAppStateLookupTimeoutSec do:^{
    state = app.state;
    if (outPid != NULL || outAx != NULL) {
      pid = (pid_t)app.processID;
      if (outAx != NULL && state >= XCUIApplicationStateRunningBackgroundSuspended) {
        ax = app.accessibilityElement;
      }
    }
  }];
  if (outPid != NULL) { *outPid = pid; }
  if (outAx != NULL) { *outAx = ax; }
  return state;
}

static id<FBXCAccessibilityElement> _Nullable TEARecoverAxElement(
  id<FBXCAccessibilityElement> _Nullable primaryAx,
  pid_t pid,
  id<FBXCAccessibilityElement> _Nullable fallbackAx
)
{
  if (primaryAx != nil) { return primaryAx; }
  if (pid > 0) {
    XCUIApplication *monitored = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:pid];
    if (monitored.accessibilityElement != nil) { return monitored.accessibilityElement; }
  }
  return fallbackAx;
}

static NSArray<NSString *> *TEASpringBoardAlertProbeAttributes(void)
{
  static NSArray<NSString *> *cached = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    NSArray<NSString *> *minimal = @[
      @"XC_kAXXCAttributeElementType",
      @"XC_kAXXCAttributeFrame",
    ];
    Class snapshotClass = NSClassFromString(@"XCElementSnapshot");
    if ([snapshotClass respondsToSelector:@selector(sanitizedElementSnapshotHierarchyAttributesForAttributes:isMacOS:)]) {
      NSArray<NSString *> *sanitized =
        [snapshotClass sanitizedElementSnapshotHierarchyAttributesForAttributes:minimal isMacOS:NO];
      cached = (sanitized.count > 0) ? sanitized.copy : minimal;
    } else {
      cached = minimal;
    }
  });
  return cached;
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

/// Bounded blocking-alert check on SpringBoard, called ONLY in the rare transition state
/// where SpringBoard is foreground while `TEALastForegroundEntry` holds a regular app
/// (to distinguish a TCC alert from Home Screen). Never invoked on regular-app `/tree` or `/ping`.
static BOOL TEASpringBoardHasBlockingAlert(void)
{
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  if (sysAx == nil) { return NO; }
  NSArray<NSString *> *attrs = TEASpringBoardAlertProbeAttributes();
  __block id<FBXCElementSnapshot> snapshot = nil;
  [FBXCAXClientProxy.sharedClient withAXTimeout:TEASpringBoardAlertCheckTimeoutSec do:^{
    NSError *snapError = nil;
    snapshot = [FBXCAXClientProxy.sharedClient snapshotForElement:sysAx
                                                       attributes:attrs
                                                          inDepth:YES
                                                            error:&snapError];
  } error:nil];
  if (snapshot == nil) { return NO; }
  return TEASnapshotContainsBlockingAlert(snapshot);
}

/// O(1) portrait-center OS hit-test checking whether SpringBoard owns the center of the screen
/// (e.g. a non-demoting SpringBoard TCC modal alert) without walking SpringBoard's AX hierarchy.
static BOOL TEAIsSpringBoardCoveringCenter(void)
{
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  pid_t sbPid = sysAx != nil ? sysAx.processIdentifier : 0;
  if (sbPid <= 0) { return NO; }

  NSError *screenError = nil;
  XCUIScreen *screen = [FBScreen currentScreenWithError:&screenError];
  double scale = screen.scale;
  CGRect boundsPx = screen.bounds;
  if (screen == nil || !isfinite(scale) || scale <= 0.0 ||
      !isfinite(boundsPx.size.width) || !isfinite(boundsPx.size.height) ||
      boundsPx.size.width <= 1.0 || boundsPx.size.height <= 1.0)
  {
    return NO;
  }
  CGFloat portraitW = MIN(boundsPx.size.width, boundsPx.size.height) / (CGFloat)scale;
  CGFloat portraitH = MAX(boundsPx.size.width, boundsPx.size.height) / (CGFloat)scale;
  CGPoint centerPt = CGPointMake(portraitW * (CGFloat)0.5, portraitH * (CGFloat)0.5);

  id<FBXCAccessibilityElement> hitElement = nil;
  @try {
    hitElement = [FBActiveAppDetectionPoint axElementWithPoint:centerPt];
  } @catch (NSException *_) {
    return NO;
  }
  return hitElement != nil && hitElement.processIdentifier == sbPid;
}

/// Resolves active AX entries via bounded `FBXCAXClientProxy.activeApplications` + session `pid -> bundleId` cache.
/// Preserves `TEALastForegroundEntry` even when `FocusedApplications` drops the app during a SpringBoard overlay.
static NSArray<TEAWDAAxAppEntry *> *TEAResolveActiveAxEntries(void)
{
  FBXCAXClientProxy *axProxy = FBXCAXClientProxy.sharedClient;
  __block NSArray<id<FBXCAccessibilityElement>> *axElements = @[];
  [axProxy withAXTimeout:TEAActiveApplicationsTimeoutSec do:^{
    axElements = [axProxy activeApplications] ?: @[];
  } error:nil];
  NSUInteger count = axElements.count;

  NSMutableSet<NSNumber *> *activePids = [NSMutableSet setWithCapacity:count];
  NSMutableArray<NSString *> *resolvedBundleIds = [NSMutableArray arrayWithCapacity:count];
  NSMutableArray<NSNumber *> *resolvedPids = [NSMutableArray arrayWithCapacity:count];
  NSMutableArray<id<FBXCAccessibilityElement>> *unknownAx = [NSMutableArray array];
  NSMutableArray<NSNumber *> *unknownIndices = [NSMutableArray array];

  NSLock *lock = TEACacheLock();
  [lock lock];
  NSMutableDictionary<NSNumber *, NSString *> *pidCache = TEABundleIdByPIDCache();
  for (NSUInteger i = 0; i < count; i++) {
    id<FBXCAccessibilityElement> axEl = axElements[i];
    pid_t pid = axEl.processIdentifier;
    if (pid > 0) { [activePids addObject:@(pid)]; }
    NSString *cached = (pid > 0) ? pidCache[@(pid)] : nil;
    [resolvedPids addObject:@(pid)];
    if (cached.length > 0) {
      [resolvedBundleIds addObject:cached];
    } else {
      [resolvedBundleIds addObject:@""];
      [unknownAx addObject:axEl];
      [unknownIndices addObject:@(i)];
    }
  }
  [lock unlock];

  NSMutableDictionary<NSNumber *, NSString *> *newlyResolved = [NSMutableDictionary dictionary];
  if (unknownAx.count > 0) {
    NSArray<NSDictionary<NSString *, id> *> *rawInfos = [XCUIApplication fb_appsInfoWithAxElements:unknownAx] ?: @[];
    for (NSUInteger j = 0; j < unknownAx.count; j++) {
      NSUInteger origIdx = [unknownIndices[j] unsignedIntegerValue];
      id<FBXCAccessibilityElement> axEl = unknownAx[j];
      NSDictionary<NSString *, id> *info = (j < rawInfos.count) ? rawInfos[j] : nil;

      pid_t pid = info != nil ? (pid_t)[info[@"pid"] intValue] : 0;
      if (pid <= 0) { pid = axEl.processIdentifier; }
      if (pid > 0) {
        [activePids addObject:@(pid)];
        resolvedPids[origIdx] = @(pid);
      }
      NSString *bundleId = (info != nil && [info[@"bundleId"] isKindOfClass:NSString.class]) ? info[@"bundleId"] : nil;
      if (bundleId.length == 0 || [bundleId isEqualToString:@"unknown"]) {
        XCUIApplication *monitored = pid > 0 ? [axProxy monitoredApplicationWithProcessIdentifier:pid] : nil;
        if (monitored.bundleID.length > 0) { bundleId = monitored.bundleID; }
      }
      if (bundleId.length > 0 && ![bundleId isEqualToString:@"unknown"]) {
        resolvedBundleIds[origIdx] = bundleId;
        if (pid > 0) { newlyResolved[@(pid)] = [bundleId copy]; }
      }
    }
  }

  [lock lock];
  NSMutableDictionary<NSNumber *, NSString *> *cache = TEABundleIdByPIDCache();
  [cache addEntriesFromDictionary:newlyResolved];
  pid_t lastFgPid = TEALastForegroundEntry.pid;
  NSMutableArray<NSNumber *> *stalePids = [NSMutableArray array];
  for (NSNumber *cachedPid in cache) {
    if (![activePids containsObject:cachedPid] && cachedPid.intValue != lastFgPid) {
      [stalePids addObject:cachedPid];
    }
  }
  [cache removeObjectsForKeys:stalePids];
  NSMutableDictionary<NSNumber *, NSString *> *readyCache = TEAReadyPIDCache();
  NSMutableArray<NSNumber *> *staleReadyPids = [NSMutableArray array];
  for (NSNumber *readyPid in readyCache) {
    if (![activePids containsObject:readyPid] && readyPid.intValue != lastFgPid) {
      [staleReadyPids addObject:readyPid];
    }
  }
  [readyCache removeObjectsForKeys:staleReadyPids];
  [lock unlock];

  NSMutableArray<TEAWDAAxAppEntry *> *entries = [NSMutableArray arrayWithCapacity:count];
  for (NSUInteger i = 0; i < count; i++) {
    NSString *bundleId = resolvedBundleIds[i];
    if (bundleId.length == 0 || [bundleId isEqualToString:@"unknown"]) { continue; }
    [entries addObject:[[TEAWDAAxAppEntry alloc] initWithBundleId:bundleId
                                                              pid:(pid_t)[resolvedPids[i] intValue]
                                                        axElement:axElements[i]]];
  }
  return entries;
}

/// Non-blocking 0.35s shallow AX cold-start readiness probe (avoids XCTest's 60s `automationSession` hang).
static TEAAXProbeStatus TEAProbeAccessibilityReadyForElement(
  id<FBXCAccessibilityElement> axElement,
  NSString *bundleId,
  pid_t pid,
  NSError * _Nullable * _Nullable outError
)
{
  if (outError != NULL) { *outError = nil; }
  if ([bundleId isEqualToString:TEASpringBoardBundleId]) {
    return axElement != nil ? TEAAXProbeStatusReady : TEAAXProbeStatusServerNotFound;
  }
  if (axElement == nil || pid <= 0) { return TEAAXProbeStatusServerNotFound; }
  if (TEAIsPIDCachedReady(pid, bundleId)) { return TEAAXProbeStatusReady; }

  __block id<FBXCElementSnapshot> shallowSnap = nil;
  __block NSError *probeError = nil;
  NSError *axTimeoutError = nil;
  BOOL inTime = [FBXCAXClientProxy.sharedClient withAXTimeout:TEAReadinessProbeTimeoutSec do:^{
    shallowSnap = [FBXCAXClientProxy.sharedClient snapshotForElement:axElement
                                                          attributes:@[@"XC_kAXXCAttributeFrame", @"XC_kAXXCAttributeElementType"]
                                                             inDepth:NO
                                                               error:&probeError];
  } error:&axTimeoutError];

  if (shallowSnap != nil) {
    TEAMarkPIDReady(pid, bundleId);
    return TEAAXProbeStatusReady;
  }
  NSError *effectiveError = probeError ?: axTimeoutError;
  if (TEAErrorIsAXServerNotFound(probeError) || TEAErrorIsAXServerNotFound(axTimeoutError)) {
    return TEAAXProbeStatusServerNotFound;
  }
  if (!inTime || TEAErrorIsAXTimeout(probeError) || TEAErrorIsAXTimeout(axTimeoutError)) {
    return TEAAXProbeStatusTimeout;
  }
  if (outError != NULL) { *outError = effectiveError; }
  return TEAAXProbeStatusOtherError;
}

static TEAWDAAxAppEntry * _Nullable TEACheckLimitedAccessPromptEntry(void)
{
  __block XCUIApplication *promptApp = nil;
  __block pid_t pid = 0;
  __block id<FBXCAccessibilityElement> axEl = nil;
  [FBXCAXClientProxy withApplicationStateTimeout:TEAAppStateLookupTimeoutSec do:^{
    promptApp = [XCUIApplication fb_limitedAccessPromptApplication];
    if (promptApp != nil) {
      pid = (pid_t)promptApp.processID;
      axEl = promptApp.accessibilityElement;
    }
  }];
  if (promptApp == nil || axEl == nil) { return nil; }
  if (pid <= 0) { pid = axEl.processIdentifier; }
  return [[TEAWDAAxAppEntry alloc] initWithBundleId:TEAContactsAlertBundleId pid:pid axElement:axEl];
}

static void TEAResolveForegroundAndAlertsFromEntries(
  NSArray<TEAWDAAxAppEntry *> *entries,
  NSString * _Nullable trimmedTarget,
  BOOL checkExternalPrompts,
  TEAWDAAxAppEntry * _Nullable * _Nonnull outForeground,
  id<FBXCAccessibilityElement> _Nullable * _Nonnull outSpringBoardAx,
  NSArray<TEAWDAAxAppEntry *> * _Nonnull * _Nonnull outExternalAlerts,
  TEAWDAAxAppEntry * _Nullable * _Nonnull outFallbackRegularApp
)
{
  NSMutableArray<TEAWDAAxAppEntry *> *regularEntries = [NSMutableArray array];
  NSMutableArray<TEAWDAAxAppEntry *> *externalCandidates = [NSMutableArray array];
  BOOL springboardInActive = NO;
  id<FBXCAccessibilityElement> springboardAx = [FBXCAXClientProxy.sharedClient systemApplication];

  for (TEAWDAAxAppEntry *entry in entries) {
    if (TEAIsIgnoredHelperBundleId(entry.bundleId)) { continue; }
    if ([entry.bundleId isEqualToString:TEASpringBoardBundleId]) {
      springboardInActive = YES;
      if (entry.axElement != nil) { springboardAx = (id<FBXCAccessibilityElement>)entry.axElement; }
      continue;
    }
    if ([entry.bundleId isEqualToString:TEAContactsAlertBundleId]) {
      [externalCandidates addObject:entry];
      continue;
    }
    [regularEntries addObject:entry];
  }

  NSMutableArray<TEAWDAAxAppEntry *> *foregroundExternalAlerts = [NSMutableArray array];
  NSMutableSet<NSString *> *seenAlerts = [NSMutableSet set];
  for (TEAWDAAxAppEntry *candidate in externalCandidates) {
    if ([seenAlerts containsObject:candidate.bundleId]) { continue; }
    [seenAlerts addObject:candidate.bundleId];
    if (TEAQueryAppStateBounded(candidate.bundleId, NULL, NULL) == XCUIApplicationStateRunningForeground) {
      [foregroundExternalAlerts addObject:candidate];
    }
  }

  TEAWDAAxAppEntry *currentForeground = nil;
  TEAWDAAxAppEntry *fallbackRegular = nil;
  TEAWDAAxAppEntry *lastFg = TEAReadLastForeground();
  NSString *checkedBundleId = nil;

  // Fast-path when `TEALastForegroundEntry` is still present in `regularEntries`.
  if (lastFg != nil) {
    for (TEAWDAAxAppEntry *entry in regularEntries) {
      if ([entry.bundleId isEqualToString:lastFg.bundleId]) {
        fallbackRegular = entry;
        if (trimmedTarget == nil || [trimmedTarget isEqualToString:lastFg.bundleId]) {
          checkedBundleId = lastFg.bundleId;
          if (TEAQueryAppStateBounded(lastFg.bundleId, NULL, NULL) == XCUIApplicationStateRunningForeground) {
            currentForeground = entry;
          }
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
      if (TEAQueryAppStateBounded(entry.bundleId, NULL, NULL) == XCUIApplicationStateRunningForeground) {
        currentForeground = entry;
        break;
      }
    }
  }

  // Mirrors WDA `FBSession.m:360-362`: when iOS 26 drops the underlying app from `FocusedApplications`
  // during a SpringBoard TCC alert, query `TEALastForegroundEntry`'s state directly.
  if (currentForeground == nil && lastFg != nil && ![lastFg.bundleId isEqualToString:checkedBundleId]) {
    pid_t queriedPid = 0;
    id<FBXCAccessibilityElement> queriedAx = nil;
    XCUIApplicationState lastState = TEAQueryAppStateBounded(lastFg.bundleId, &queriedPid, &queriedAx);
    pid_t effectivePid = queriedPid > 0 ? queriedPid : lastFg.pid;
    id<FBXCAccessibilityElement> reusableCachedAx =
      (queriedPid > 0 && lastFg.pid > 0 && queriedPid != lastFg.pid) ? nil : (id<FBXCAccessibilityElement>)lastFg.axElement;
    id<FBXCAccessibilityElement> effectiveAx = TEARecoverAxElement(queriedAx, effectivePid, reusableCachedAx);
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

  if (checkExternalPrompts && currentForeground == nil && ![seenAlerts containsObject:TEAContactsAlertBundleId]) {
    TEAWDAAxAppEntry *limitedPrompt = TEACheckLimitedAccessPromptEntry();
    if (limitedPrompt != nil) { [foregroundExternalAlerts addObject:limitedPrompt]; }
  }

  if (currentForeground != nil) {
    TEARecordLastForeground(currentForeground.bundleId, currentForeground.pid, (id<FBXCAccessibilityElement>)currentForeground.axElement);
  } else if (foregroundExternalAlerts.count > 0 && fallbackRegular != nil) {
    currentForeground = fallbackRegular;
    TEARecordLastForeground(currentForeground.bundleId, currentForeground.pid, (id<FBXCAccessibilityElement>)currentForeground.axElement);
  } else if (foregroundExternalAlerts.count > 0) {
    currentForeground = foregroundExternalAlerts.firstObject;
  } else if (springboardAx != nil) {
    if (springboardInActive || TEAQueryAppStateBounded(TEASpringBoardBundleId, NULL, NULL) == XCUIApplicationStateRunningForeground) {
      currentForeground = [[TEAWDAAxAppEntry alloc] initWithBundleId:TEASpringBoardBundleId
                                                                 pid:springboardAx.processIdentifier
                                                           axElement:springboardAx];
    }
  }

  *outForeground = currentForeground;
  *outSpringBoardAx = springboardAx;
  *outExternalAlerts = foregroundExternalAlerts.copy;
  *outFallbackRegularApp = fallbackRegular;
}

static NSArray<TEAWDAAxAppEntry *> *TEAFilterExternalAlertsExcludingBundleId(
  NSArray<TEAWDAAxAppEntry *> *alerts,
  NSString * _Nullable excludedBundleId
)
{
  if (alerts.count == 0 || excludedBundleId.length == 0) { return alerts; }
  NSMutableArray<TEAWDAAxAppEntry *> *filtered = [NSMutableArray arrayWithCapacity:alerts.count];
  for (TEAWDAAxAppEntry *entry in alerts) {
    if (![entry.bundleId isEqualToString:excludedBundleId]) { [filtered addObject:entry]; }
  }
  return filtered.copy;
}

static NSString * _Nullable TEAResolveBundleIdForPID(pid_t pid)
{
  if (pid <= 0) { return nil; }
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  if (sysAx != nil && sysAx.processIdentifier == pid) { return TEASpringBoardBundleId; }
  NSLock *lock = TEACacheLock();
  [lock lock];
  NSString *cached = TEABundleIdByPIDCache()[@(pid)];
  if (cached.length == 0 && TEALastForegroundEntry.pid == pid) { cached = TEALastForegroundEntry.bundleId; }
  [lock unlock];
  if (cached.length > 0) { return cached; }
  NSString *bid = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:pid].bundleID;
  return (bid.length > 0 && ![bid isEqualToString:@"unknown"]) ? bid : nil;
}

static UIInterfaceOrientation TEAQueryInterfaceOrientationForPID(pid_t pid)
{
  if (pid <= 0) { return UIInterfaceOrientationUnknown; }
  XCUIApplication *app = [FBXCAXClientProxy.sharedClient monitoredApplicationWithProcessIdentifier:pid];
  if (app == nil) { return UIInterfaceOrientationUnknown; }
  __block UIInterfaceOrientation orientation = UIInterfaceOrientationUnknown;
  [FBXCAXClientProxy withApplicationStateTimeout:TEAAppStateLookupTimeoutSec do:^{
    @try {
      orientation = app.interfaceOrientation;
    } @catch (NSException *_) {
      orientation = UIInterfaceOrientationUnknown;
    }
  }];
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

static TEAWDAAxAppEntry * _Nullable TEAResolveEffectiveForegroundEntry(void)
{
  TEAWDAAxAppEntry *foreground = nil;
  id<FBXCAccessibilityElement> sbAx = nil;
  NSArray<TEAWDAAxAppEntry *> *externalAlerts = @[];
  TEAWDAAxAppEntry *fallbackRegular = nil;
  TEAResolveForegroundAndAlertsFromEntries(
    TEAResolveActiveAxEntries(), nil, NO, &foreground, &sbAx, &externalAlerts, &fallbackRegular
  );

  if ([foreground.bundleId isEqualToString:TEASpringBoardBundleId] && fallbackRegular != nil) {
    if (externalAlerts.count > 0 || TEASpringBoardHasBlockingAlert()) {
      return fallbackRegular;
    }
    TEARecordLastForeground(nil, 0, nil);
  }
  return foreground;
}

static TEAWDASnapshotContextResolution *TEAResolveSnapshotContext(NSString * _Nullable targetBundleId)
{
  NSString *trimmedTarget = [targetBundleId stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (trimmedTarget.length == 0) { trimmedTarget = nil; }

  NSArray<TEAWDAAxAppEntry *> *entries = TEAResolveActiveAxEntries();
  TEAWDAAxAppEntry *foreground = nil;
  id<FBXCAccessibilityElement> springboardAx = nil;
  NSArray<TEAWDAAxAppEntry *> *externalAlerts = @[];
  TEAWDAAxAppEntry *fallbackRegular = nil;
  TEAResolveForegroundAndAlertsFromEntries(
    entries, trimmedTarget, YES, &foreground, &springboardAx, &externalAlerts, &fallbackRegular
  );

  // Case A: Explicit target bundle ID (from GET /accessibility_ready?app_id=...).
  if (trimmedTarget != nil) {
    if ([trimmedTarget isEqualToString:TEASpringBoardBundleId]) {
      BOOL sbReady = (springboardAx != nil);
      return [[TEAWDASnapshotContextResolution alloc]
        initWithReady:sbReady
       activeBundleId:sbReady ? TEASpringBoardBundleId : foreground.bundleId
            activePid:sbReady ? springboardAx.processIdentifier : 0
      activeAxElement:sbReady ? springboardAx : nil
               detail:sbReady ? nil : @"SpringBoard accessibility element is unavailable."
 externalAlertEntries:sbReady ? TEAFilterExternalAlertsExcludingBundleId(externalAlerts, TEASpringBoardBundleId) : @[]
   fallbackRegularApp:fallbackRegular];
    }

    id<FBXCAccessibilityElement> targetAx = nil;
    pid_t targetPid = 0;
    for (TEAWDAAxAppEntry *entry in entries) {
      if ([entry.bundleId isEqualToString:trimmedTarget]) {
        targetAx = (id<FBXCAccessibilityElement>)entry.axElement;
        targetPid = entry.pid;
        break;
      }
    }

    BOOL targetIsForeground = [foreground.bundleId isEqualToString:trimmedTarget];
    if (targetIsForeground && targetAx == nil) {
      targetAx = (id<FBXCAccessibilityElement>)foreground.axElement;
      if (targetPid <= 0) { targetPid = foreground.pid; }
    }
    if (!targetIsForeground || targetAx == nil) {
      pid_t queriedPid = 0;
      id<FBXCAccessibilityElement> queriedAx = nil;
      XCUIApplicationState targetState = TEAQueryAppStateBounded(trimmedTarget, &queriedPid, &queriedAx);
      if (targetPid <= 0 && queriedPid > 0) { targetPid = queriedPid; }
      targetAx = TEARecoverAxElement(targetAx ?: queriedAx, targetPid, nil);
      if (!targetIsForeground) {
        BOOL springboardOverlayOverTarget =
          [foreground.bundleId isEqualToString:TEASpringBoardBundleId] &&
          fallbackRegular != nil &&
          [fallbackRegular.bundleId isEqualToString:trimmedTarget] &&
          (externalAlerts.count > 0 || TEASpringBoardHasBlockingAlert());
        targetIsForeground = (targetState == XCUIApplicationStateRunningForeground) ||
          ((targetState == XCUIApplicationStateRunningBackground ||
            targetState == XCUIApplicationStateRunningBackgroundSuspended) &&
           springboardOverlayOverTarget);
      }
    }
    if (targetPid <= 0 && targetAx != nil) { targetPid = targetAx.processIdentifier; }

    if (!targetIsForeground) {
      NSString *fgNote = foreground.bundleId != nil
        ? [NSString stringWithFormat:@" (current foreground: %@)", foreground.bundleId] : @"";
      return [[TEAWDASnapshotContextResolution alloc]
        initWithReady:NO
       activeBundleId:foreground.bundleId
            activePid:0
      activeAxElement:nil
               detail:[NSString stringWithFormat:@"Waiting for target app '%@' to finish launching and enter foreground%@.", trimmedTarget, fgNote]
 externalAlertEntries:@[]
   fallbackRegularApp:fallbackRegular];
    }

    if (targetAx == nil) {
      return [[TEAWDASnapshotContextResolution alloc]
        initWithReady:NO
       activeBundleId:trimmedTarget
            activePid:targetPid
      activeAxElement:nil
               detail:[NSString stringWithFormat:@"Target app '%@' is starting up and has not registered with the accessibility server yet.", trimmedTarget]
 externalAlertEntries:@[]
   fallbackRegularApp:fallbackRegular];
    }

    NSError *probeError = nil;
    TEAAXProbeStatus status = TEAProbeAccessibilityReadyForElement(targetAx, trimmedTarget, targetPid, &probeError);
    if (status == TEAAXProbeStatusReady) {
      if (![trimmedTarget isEqualToString:TEAContactsAlertBundleId] && targetPid > 0) {
        TEARecordLastForeground(trimmedTarget, targetPid, targetAx);
      }
      return [[TEAWDASnapshotContextResolution alloc]
        initWithReady:YES
       activeBundleId:trimmedTarget
            activePid:targetPid
      activeAxElement:targetAx
               detail:nil
 externalAlertEntries:TEAFilterExternalAlertsExcludingBundleId(externalAlerts, trimmedTarget)
   fallbackRegularApp:fallbackRegular];
    }
    return [[TEAWDASnapshotContextResolution alloc]
      initWithReady:NO
     activeBundleId:trimmedTarget
          activePid:targetPid
    activeAxElement:targetAx
             detail:TEAFormatReadinessProbeFailureDetail(YES, trimmedTarget, status, probeError)
externalAlertEntries:@[]
 fallbackRegularApp:fallbackRegular];
  }

  // Case B: No explicit target bundle ID — inspect the current foreground app.
  if (foreground == nil || foreground.axElement == nil) {
    return [[TEAWDASnapshotContextResolution alloc]
      initWithReady:NO
     activeBundleId:nil
          activePid:0
    activeAxElement:nil
             detail:@"No foreground application is currently reporting accessibility readiness."
externalAlertEntries:@[]
 fallbackRegularApp:fallbackRegular];
  }

  if ([foreground.bundleId isEqualToString:TEASpringBoardBundleId]) {
    return [[TEAWDASnapshotContextResolution alloc]
      initWithReady:YES
     activeBundleId:TEASpringBoardBundleId
          activePid:foreground.pid
    activeAxElement:foreground.axElement
             detail:nil
externalAlertEntries:TEAFilterExternalAlertsExcludingBundleId(externalAlerts, TEASpringBoardBundleId)
 fallbackRegularApp:fallbackRegular];
  }

  NSError *probeError = nil;
  TEAAXProbeStatus status = TEAProbeAccessibilityReadyForElement(
    (id<FBXCAccessibilityElement>)foreground.axElement, foreground.bundleId, foreground.pid, &probeError
  );
  if (status == TEAAXProbeStatusReady) {
    return [[TEAWDASnapshotContextResolution alloc]
      initWithReady:YES
     activeBundleId:foreground.bundleId
          activePid:foreground.pid
    activeAxElement:foreground.axElement
             detail:nil
externalAlertEntries:TEAFilterExternalAlertsExcludingBundleId(externalAlerts, foreground.bundleId)
 fallbackRegularApp:fallbackRegular];
  }
  return [[TEAWDASnapshotContextResolution alloc]
    initWithReady:NO
   activeBundleId:foreground.bundleId
        activePid:foreground.pid
  activeAxElement:foreground.axElement
           detail:TEAFormatReadinessProbeFailureDetail(NO, foreground.bundleId, status, probeError)
externalAlertEntries:@[]
 fallbackRegularApp:fallbackRegular];
}

#pragma mark - TEAWDABridge

@implementation TEAWDABridge

+ (void)configureWithSnapshotMaxDepth:(NSInteger)maxDepth
                  snapshotMaxChildren:(NSInteger)maxChildren
{
  int clampedDepth = (int)MIN((NSInteger)62, MAX((NSInteger)1, maxDepth));
  int clampedChildren = (int)MAX((NSInteger)1, maxChildren);

  FBConfiguration *config = FBConfiguration.sharedInstance;
  // Keep global waitForIdleTimeout and animationCoolOffTimeout at 0.0 so snapshots and
  // pointer gestures never stall on busy/animated apps (callers explicitly settle before observing).
  config.waitForIdleTimeout = 0.0;
  config.animationCoolOffTimeout = 0.0;
  config.accessibilityDeadline = 0.0;
  config.snapshotMaxDepth = clampedDepth;
  config.snapshotMaxChildren = clampedChildren;
  config.shouldUseCompactResponses = YES;
  [config disableRemoteQueryEvaluation];
  [config disableApplicationUIInterruptionsHandling];
  [config disableScreenshots];
  [config disableScreenRecordings];
  [[NSUserDefaults standardUserDefaults] setBool:YES forKey:@"DisableDiagnosticScreenshots"];
  FBSetCustomParameterForElementSnapshot(@"maxArrayCount", @(clampedChildren));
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
      rawBoundsPx.size.width <= 1.0 || rawBoundsPx.size.height <= 1.0)
  {
    if (error != NULL) {
      *error = screenError ?: TEAMakeWDAError(@"DisplayMetricsUnavailable", NO, @"XCUIScreen returned invalid display bounds or scale.");
    }
    return nil;
  }

  BOOL hasValidNonSquareSnapshot =
    isfinite(knownSnapshotSize.width) && isfinite(knownSnapshotSize.height) &&
    knownSnapshotSize.width > 1.0 && knownSnapshotSize.height > 1.0 &&
    fabs(knownSnapshotSize.width - knownSnapshotSize.height) > 0.5;

  // 1. Primary: foreground application's UIInterfaceOrientation (matches WDA FBCustomCommands.m:176-184).
  // When activePid == 0 (/ping, /click_screen, /swipe), read cached last-foreground PID in O(1)
  // rather than enumerating activeApplications or querying SpringBoard overlays.
  pid_t resolvedPid = activePid > 0 ? activePid : TEAReadLastForeground().pid;
  UIInterfaceOrientation reportedOrientation = TEAQueryInterfaceOrientationForPID(resolvedPid);

  // 2. Fallback 1: SpringBoard's UIInterfaceOrientation when foreground app orientation is unknown.
  // Guard against portrait-locked SpringBoard overriding a known landscape snapshot.
  if (reportedOrientation == UIInterfaceOrientationUnknown) {
    id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
    pid_t sbPid = sysAx != nil ? sysAx.processIdentifier : 0;
    if (sbPid > 0 && sbPid != resolvedPid) {
      UIInterfaceOrientation sbOrientation = TEAQueryInterfaceOrientationForPID(sbPid);
      if (sbOrientation != UIInterfaceOrientationUnknown) {
        BOOL conflictsWithSnapshot =
          hasValidNonSquareSnapshot &&
          ((knownSnapshotSize.width > knownSnapshotSize.height) != UIInterfaceOrientationIsLandscape(sbOrientation));
        if (!conflictsWithSnapshot) {
          reportedOrientation = sbOrientation;
        }
      }
    }
  }

  // 3. Fallback 2: Infer layout dimensions from knownSnapshotSize ONLY when truly unknown,
  // keeping reportedOrientation as Unknown (0) so Swift leaves rotation=nil (never fabricates 90 vs 270).
  UIInterfaceOrientation layoutOrientation = reportedOrientation;
  if (layoutOrientation == UIInterfaceOrientationUnknown) {
    if (hasValidNonSquareSnapshot) {
      layoutOrientation = (knownSnapshotSize.width > knownSnapshotSize.height)
        ? UIInterfaceOrientationLandscapeRight
        : UIInterfaceOrientationPortrait;
    } else {
      layoutOrientation = UIInterfaceOrientationPortrait;
    }
  }

  // Mirrors WDA `FBCustomCommands.m:173-184`: `XCUIScreen.bounds` is in physical pixels.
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

+ (BOOL)isSpringBoardCoveringCenter
{
  return TEAIsSpringBoardCoveringCenter();
}

+ (nullable NSString *)foregroundBundleId
{
  return TEAResolveEffectiveForegroundEntry().bundleId;
}

+ (BOOL)probeAccessibilityReadyForAxElement:(id)axElement
                                   bundleId:(NSString *)bundleId
                                        pid:(pid_t)pid
                                     detail:(NSString * _Nullable * _Nullable)outDetail
{
  if (outDetail != NULL) { *outDetail = nil; }
  NSError *probeError = nil;
  TEAAXProbeStatus status = TEAProbeAccessibilityReadyForElement(
    (id<FBXCAccessibilityElement>)axElement, bundleId, pid, &probeError
  );
  if (status == TEAAXProbeStatusReady) { return YES; }
  if (outDetail != NULL) {
    *outDetail = TEAFormatReadinessProbeFailureDetail(NO, bundleId, status, probeError);
  }
  return NO;
}

+ (void)recordForegroundBundleId:(NSString *)bundleId pid:(pid_t)pid axElement:(nullable id)axElement
{
  TEARecordLastForeground(bundleId, pid, (id<FBXCAccessibilityElement>)axElement);
}

+ (void)clearLastForeground
{
  TEARecordLastForeground(nil, 0, nil);
}

+ (TEAWDAReadinessResult *)checkAccessibilityReadinessForTargetBundleId:(nullable NSString *)targetBundleId
{
  TEAWDASnapshotContextResolution *resolved = TEAResolveSnapshotContext(targetBundleId);
  return [[TEAWDAReadinessResult alloc] initWithReady:resolved.isReady
                                       activeBundleId:resolved.activeBundleId
                                               detail:resolved.detail];
}

+ (TEAWDASnapshotContextResolution *)resolveActiveSnapshotContext
{
  return TEAResolveSnapshotContext(nil);
}

+ (nullable id<XCUIElementSnapshot>)captureSnapshotForAxElement:(id)axElement
                                                       bundleId:(NSString *)bundleId
                                                            pid:(pid_t)pid
                                                        timeout:(NSTimeInterval)timeout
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

  NSTimeInterval effectiveTimeout = timeout > 0 ? timeout : (isSpringBoard ? 2.0 : 4.0);
  NSArray<NSString *> *attrs = TEASnapshotAttributes();
  id<FBXCAccessibilityElement> fbAxElement = (id<FBXCAccessibilityElement>)axElement;

  __block id<FBXCElementSnapshot> snapshot = nil;
  __block NSError *snapError = nil;
  NSError *axTimeoutError = nil;
  BOOL completedInTime = [FBXCAXClientProxy.sharedClient withAXTimeout:effectiveTimeout do:^{
    snapshot = [FBXCAXClientProxy.sharedClient snapshotForElement:fbAxElement
                                                       attributes:attrs
                                                          inDepth:YES
                                                            error:&snapError];
  } error:&axTimeoutError];

  if (snapshot != nil) {
    pid_t resolvedPid = pid > 0 ? pid : fbAxElement.processIdentifier;
    if (resolvedPid > 0 && !isSpringBoard) { TEAMarkPIDReady(resolvedPid, bundleId); }
    return (id<XCUIElementSnapshot>)snapshot;
  }

  NSError *effectiveError = snapError ?: axTimeoutError;
  if (effectiveError == nil) {
    if (!completedInTime) {
      effectiveError = TEAMakeWDAError(
        isSpringBoard ? @"SpringBoardTimeout" : @"SnapshotTimeout",
        YES,
        [NSString stringWithFormat:@"Timed out capturing accessibility snapshot for '%@' after %.1fs.", bundleId, effectiveTimeout]
      );
    } else {
      effectiveError = TEAMakeWDAError(
        isSpringBoard ? @"SpringBoardNil" : @"SnapshotNil",
        NO,
        [NSString stringWithFormat:@"Accessibility snapshot for '%@' returned nil.", bundleId]
      );
    }
  }
  if (!isSpringBoard && (TEAErrorIsAXServerNotFound(effectiveError) || TEAErrorIsAXTimeout(effectiveError) || !completedInTime)) {
    TEAEvictReadyCacheForBundleId(bundleId);
  }
  if (error != NULL) { *error = effectiveError; }
  return nil;
}

+ (nullable id<XCUIElementSnapshot>)captureSpringBoardSnapshotWithTimeout:(NSTimeInterval)timeout
                                                                    error:(NSError * _Nullable * _Nullable)error
{
  id<FBXCAccessibilityElement> sysAx = [FBXCAXClientProxy.sharedClient systemApplication];
  return [self captureSnapshotForAxElement:sysAx
                                  bundleId:TEASpringBoardBundleId
                                       pid:sysAx.processIdentifier
                                   timeout:timeout
                                     error:error];
}

+ (nullable NSString *)uidForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil || ![(NSObject *)snapshot respondsToSelector:@selector(accessibilityElement)]) { return nil; }
  id<FBXCAccessibilityElement> axElement = ((id<FBXCElementSnapshot>)snapshot).accessibilityElement;
  if (axElement == nil) { return nil; }
  NSString *uid = [FBElementUtils uidWithAccessibilityElement:axElement];
  return uid.length > 0 ? uid : nil;
}

+ (pid_t)processIdentifierForSnapshot:(id<XCUIElementSnapshot>)snapshot
{
  if (snapshot == nil || ![(NSObject *)snapshot respondsToSelector:@selector(accessibilityElement)]) { return 0; }
  id<FBXCAccessibilityElement> axElement = ((id<FBXCElementSnapshot>)snapshot).accessibilityElement;
  return axElement != nil ? axElement.processIdentifier : 0;
}

+ (nullable TEAWDAHitTestResult *)hitTestAtPortraitPoint:(CGPoint)point
                                             expectedPid:(pid_t)expectedPid
                                                 timeout:(NSTimeInterval)timeout
{
  if (!isfinite(point.x) || !isfinite(point.y)) { return nil; }
  id<FBXCAccessibilityElement> hitElement = nil;
  @try {
    hitElement = [FBActiveAppDetectionPoint axElementWithPoint:point];
  } @catch (NSException *exception) {
    return nil;
  }
  if (hitElement == nil) { return nil; }

  pid_t hitPid = hitElement.processIdentifier;
  if (hitPid <= 0) { return nil; }

  int64_t windowContextID = 0;
  NSString *hitBundleId = nil;
  if (expectedPid <= 0 || hitPid == expectedPid) {
    NSTimeInterval attrTimeout = timeout > 0 ? timeout : TEAHitTestAttributeTimeoutSec;
    __block NSDictionary *attrs = nil;
    [FBXCAXClientProxy.sharedClient withAXTimeout:attrTimeout do:^{
      NSError *attrError = nil;
      attrs = [FBXCAXClientProxy.sharedClient attributesForElement:hitElement
                                                        attributes:@[@"XC_kAXXCAttributeWindowContextId"]
                                                             error:&attrError];
    } error:nil];
    NSNumber *ctxNum = attrs[@"XC_kAXXCAttributeWindowContextId"];
    if ([ctxNum isKindOfClass:NSNumber.class]) {
      windowContextID = (int64_t)ctxNum.unsignedIntValue;
    }
  } else {
    hitBundleId = TEAResolveBundleIdForPID(hitPid);
  }
  return [[TEAWDAHitTestResult alloc] initWithPid:hitPid windowContextID:windowContextID bundleId:hitBundleId];
}

+ (BOOL)synthesizePointerGestureWithStartPoint:(CGPoint)startPoint
                                   hasEndPoint:(BOOL)hasEndPoint
                                      endPoint:(CGPoint)endPoint
                                 moveOffsetSec:(NSTimeInterval)moveOffsetSec
                                 liftOffsetSec:(NSTimeInterval)liftOffsetSec
                          interfaceOrientation:(NSInteger)interfaceOrientation
                                          name:(NSString *)name
                                         error:(NSError * _Nullable * _Nullable)error
{
  long long displayID = [FBScreen displayID];
  UIInterfaceOrientation orientation = (UIInterfaceOrientation)interfaceOrientation;
  XCSynthesizedEventRecord *record = nil;

  if (hasEndPoint && moveOffsetSec > 0.0) {
    CGFloat distance = (CGFloat)hypot(endPoint.x - startPoint.x, endPoint.y - startPoint.y);
    if (distance >= 1.0) {
      record = [XCUIApplication fb_pressDragEventFromPoint:startPoint
                                               forDuration:0.0
                                                   toPoint:endPoint
                                           pointsPerSecond:(distance / (CGFloat)moveOffsetSec)
                                       thenHoldForDuration:MAX(0.0, liftOffsetSec - moveOffsetSec)
                                                 displayID:displayID
                                      interfaceOrientation:orientation];
    }
  }

  if (record == nil) {
    XCPointerEventPath *path = [[XCPointerEventPath alloc] initForTouchAtPoint:startPoint offset:0.0];
    if (hasEndPoint && moveOffsetSec > 0.0) { [path moveToPoint:endPoint atOffset:moveOffsetSec]; }
    [path liftUpAtOffset:MAX(0.01, liftOffsetSec)];

    NSString *eventName = name.length > 0 ? name : @"TEA Pointer Gesture";
    record = [XCSynthesizedEventRecord instancesRespondToSelector:@selector(initWithName:displayID:interfaceOrientation:)]
      ? [[XCSynthesizedEventRecord alloc] initWithName:eventName displayID:(unsigned long long)displayID interfaceOrientation:orientation]
      : [[XCSynthesizedEventRecord alloc] initWithName:eventName interfaceOrientation:orientation];
    [record addPointerEventPath:path];
  }

  return [FBXCTestDaemonsProxy synthesizeEventWithRecord:record error:error];
}

+ (BOOL)typeText:(NSString *)text typingSpeed:(NSUInteger)typingSpeed error:(NSError * _Nullable * _Nullable)error
{
  if (text.length == 0) {
    if (error != NULL) {
      *error = TEAMakeWDAError(@"InvalidArgument", NO, @"text must be non-empty on iOS; empty string does not clear existing text.");
    }
    return NO;
  }
  return FBTypeText(text, typingSpeed > 0 ? typingSpeed : TEADefaultTypingSpeed, error);
}

+ (BOOL)pressHomeWithError:(NSError * _Nullable * _Nullable)error
{
  BOOL ok = [[XCUIDevice sharedDevice] fb_pressButton:@"home" forDuration:nil error:error];
  if (ok) {
    TEARecordLastForeground(nil, 0, nil);
  }
  return ok;
}

typedef struct {
  BOOL valid;
  NSInteger orientation;
  NSInteger widthPx;
  NSInteger heightPx;
} TEAJpegImageProperties;

static NSLock *TEAScreenshotLock(void)
{
  static NSLock *lock = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{ lock = [[NSLock alloc] init]; });
  return lock;
}

static TEAJpegImageProperties TEAReadJpegImageProperties(NSData *data)
{
  TEAJpegImageProperties result = { NO, 1, 0, 0 };
  if (data.length < 2) { return result; }
  const uint8_t *bytes = (const uint8_t *)data.bytes;
  if (bytes[0] != 0xFF || bytes[1] != 0xD8) { return result; }

  CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
  if (source == NULL) { return result; }
  CFDictionaryRef props = CGImageSourceCopyPropertiesAtIndex(source, 0, NULL);
  if (props != NULL) {
    NSInteger orientation = 1;
    CFTypeRef orientVal = CFDictionaryGetValue(props, kCGImagePropertyOrientation);
    if (orientVal != NULL && CFGetTypeID(orientVal) == CFNumberGetTypeID()) {
      int raw = 1;
      if (CFNumberGetValue((CFNumberRef)orientVal, kCFNumberIntType, &raw)) {
        orientation = raw;
      }
    }
    NSInteger widthPx = 0;
    CFTypeRef widthVal = CFDictionaryGetValue(props, kCGImagePropertyPixelWidth);
    if (widthVal != NULL && CFGetTypeID(widthVal) == CFNumberGetTypeID()) {
      int rawW = 0;
      if (CFNumberGetValue((CFNumberRef)widthVal, kCFNumberIntType, &rawW) && rawW > 0) {
        widthPx = rawW;
      }
    }
    NSInteger heightPx = 0;
    CFTypeRef heightVal = CFDictionaryGetValue(props, kCGImagePropertyPixelHeight);
    if (heightVal != NULL && CFGetTypeID(heightVal) == CFNumberGetTypeID()) {
      int rawH = 0;
      if (CFNumberGetValue((CFNumberRef)heightVal, kCFNumberIntType, &rawH) && rawH > 0) {
        heightPx = rawH;
      }
    }
    result.orientation = orientation;
    result.widthPx = widthPx;
    result.heightPx = heightPx;
    result.valid = (widthPx > 0 && heightPx > 0);
    CFRelease(props);
  }
  CFRelease(source);
  return result;
}

static FBImageProcessor *TEASharedImageProcessor(void)
{
  static FBImageProcessor *processor = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    processor = [[FBImageProcessor alloc] init];
  });
  return processor;
}

+ (nullable TEAWDACapturedJpeg *)captureJpegScreenshotWithQuality:(CGFloat)compressionQuality
                                                          timeout:(NSTimeInterval)timeout
                                                            error:(NSError * _Nullable * _Nullable)error
{
  CGFloat clampedQuality = MIN((CGFloat)1.0, MAX((CGFloat)0.01, compressionQuality));
  NSTimeInterval effectiveTimeout = timeout > 0 ? timeout : 5.0;
  NSLock *lock = TEAScreenshotLock();
  [lock lock];
  TEAWDACapturedJpeg *captured = nil;
  NSError *localError = nil;
  @try {
    @autoreleasepool {
      NSError *screenError = nil;
      XCUIScreen *screen = [FBScreen currentScreenWithError:&screenError];
      if (screen == nil) {
        localError = screenError;
      } else {
        NSError *captureError = nil;
        NSData *rawData = [FBScreenshot takeInOriginalResolutionWithScreenID:screen.displayID
                                                          compressionQuality:clampedQuality
                                                                         uti:UTTypeJPEG
                                                                     timeout:effectiveTimeout
                                                                       error:&captureError];
        if (rawData == nil) {
          localError = captureError;
        } else {
          // Fast-path upright portrait JPEG screenshots (SOI 0xFF 0xD8 + EXIF orientation 1 + valid
          // pixel dimensions) in a single ImageIO pass without allocating FBImageProcessor or decoding
          // the bitmap; non-JPEG or rotated payloads fall through to FBImageProcessor.
          TEAJpegImageProperties rawProps = TEAReadJpegImageProperties(rawData);
          if (rawProps.valid && rawProps.orientation == 1) {
            captured = [[TEAWDACapturedJpeg alloc] initWithData:rawData
                                                        widthPx:rawProps.widthPx
                                                       heightPx:rawProps.heightPx];
          } else {
            NSError *processError = nil;
            NSData *processed = [TEASharedImageProcessor() scaledImageWithData:rawData
                                                                           uti:UTTypeJPEG
                                                                 scalingFactor:1.0
                                                            compressionQuality:clampedQuality
                                                                         error:&processError];
            if (processed == nil || processed.length == 0) {
              localError = processError ?: TEAMakeWDAError(@"ImageProcessingFailed", NO, @"Failed to process JPEG screenshot via FBImageProcessor.");
            } else {
              // Verify rotation was actually baked into pixel data and extract final normalized dimensions.
              TEAJpegImageProperties processedProps = TEAReadJpegImageProperties(processed);
              if (!processedProps.valid || processedProps.orientation != 1) {
                NSString *detail = (processedProps.orientation != 1)
                  ? @"FBImageProcessor returned unnormalized rotated JPEG data."
                  : @"FBImageProcessor returned invalid JPEG screenshot data or pixel dimensions.";
                localError = processError ?: TEAMakeWDAError(@"ImageProcessingFailed", NO, detail);
              } else {
                captured = [[TEAWDACapturedJpeg alloc] initWithData:processed
                                                            widthPx:processedProps.widthPx
                                                           heightPx:processedProps.heightPx];
              }
            }
          }
        }
      }
    }
  } @finally {
    [lock unlock];
  }
  if (captured == nil && error != NULL) {
    *error = localError;
  }
  return captured;
}

+ (BOOL)setClipboardText:(NSString *)text error:(NSError * _Nullable * _Nullable)error
{
  NSData *utf8Data = [text dataUsingEncoding:NSUTF8StringEncoding];
  if (utf8Data == nil) {
    if (error != NULL) {
      *error = TEAMakeWDAError(@"ClipboardEncodeFailed", NO, @"Failed to encode clipboard text as UTF-8.");
    }
    return NO;
  }
  return [FBPasteboard setData:utf8Data forType:@"plaintext" error:error];
}

+ (BOOL)openUrl:(NSString *)url error:(NSError * _Nullable * _Nullable)error
{
  BOOL ok = [[XCUIDevice sharedDevice] fb_openUrl:url error:error];
  if (ok) {
    TEARecordLastForeground(nil, 0, nil);
  }
  return ok;
}

+ (BOOL)terminateApplicationWithBundleId:(NSString *)bundleId
                                 timeout:(NSTimeInterval)timeout
                                   error:(NSError * _Nullable * _Nullable)error
{
  TEAEvictSessionCachesForBundleId(bundleId);
  NSTimeInterval effectiveTimeout = timeout > 0 ? timeout : 5.0;
  __block NSException *caughtException = nil;
  BOOL completedInTime = [FBXCAXClientProxy withApplicationStateTimeout:effectiveTimeout do:^{
    @try {
      [[[XCUIApplication alloc] initWithBundleIdentifier:bundleId] terminate];
    } @catch (NSException *exception) {
      caughtException = exception;
    }
  }];
  if (caughtException != nil) {
    if (error != NULL) {
      NSString *reason = caughtException.reason.length > 0 ? caughtException.reason : caughtException.name;
      *error = TEAMakeWDAError(@"TerminateFailed", NO, [NSString stringWithFormat:@"Failed to terminate application '%@': %@", bundleId, reason]);
    }
    return NO;
  }
  if (!completedInTime) {
    if (error != NULL) {
      *error = TEAMakeWDAError(@"TerminateTimeout", YES, [NSString stringWithFormat:@"Timed out terminating application '%@' after %.1fs.", bundleId, effectiveTimeout]);
    }
    return NO;
  }
  return YES;
}

+ (void)resetCachedReadinessState
{
  NSLock *lock = TEACacheLock();
  [lock lock];
  [TEAReadyPIDCache() removeAllObjects];
  [TEABundleIdByPIDCache() removeAllObjects];
  TEALastForegroundEntry = nil;
  [lock unlock];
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

- (BOOL)isRunning
{
  return self.server.isRunning;
}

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
  [self.server handleMethod:upperMethod
                   withPath:registeredPath
                 standalone:standalone
                      block:^(RouteRequest *routeRequest, RouteResponse *routeResponse) {
    NSString *resolvedPath = routeRequest.url.path.length > 0 ? routeRequest.url.path : registeredPath;
    TEAWDAHttpRequest *req = [[TEAWDAHttpRequest alloc] initWithMethod:upperMethod
                                                                  path:resolvedPath
                                                           queryParams:routeRequest.params ?: @{}
                                                                  body:routeRequest.body ?: [NSData data]];
    TEAWDAHttpResponse *resp = handlerCopy(req);
    [TEAWDAHttpServer applyResponse:resp toRouteResponse:routeResponse];
  }];
}

- (void)registerUnknownRouteHandler:(TEAWDAHttpRouteHandler)handler
{
  TEAWDAHttpRouteHandler handlerCopy = [handler copy];
  NSArray<NSString *> *methods = @[@"GET", @"POST", @"PUT", @"DELETE", @"PATCH", @"HEAD", @"OPTIONS"];
  for (NSString *method in methods) {
    [self.server handleMethod:method
                     withPath:@"/*"
                   standalone:YES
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
      TEAWDAHttpResponse *resp = handlerCopy(req);
      [TEAWDAHttpServer applyResponse:resp toRouteResponse:routeResponse];
    }];
  }
}

- (BOOL)startWithError:(NSError * _Nullable * _Nullable)error
{
  if (self.port == 0) {
    if (error != NULL) {
      *error = TEAMakeWDAError(@"InvalidPort", NO, @"Invalid loopback HTTP port: 0");
    }
    return NO;
  }
  return [self.server start:error];
}

- (void)stop
{
  if (self.server.isRunning) {
    [self.server stop:NO];
  }
}

@end
