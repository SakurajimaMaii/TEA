#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <XCTest/XCTest.h>

NS_ASSUME_NONNULL_BEGIN

/// Logical and physical display metrics resolved directly from WDA's `FBScreen` / `XCUIScreen.mainScreen`
/// and `FBAdjustDimensionsForApplication`.
@interface TEAWDADisplayMetrics : NSObject

@property (nonatomic, assign, readonly) double widthPt;
@property (nonatomic, assign, readonly) double heightPt;
@property (nonatomic, assign, readonly) double scale;
@property (nonatomic, assign, readonly) NSInteger widthPx;
@property (nonatomic, assign, readonly) NSInteger heightPx;
@property (nonatomic, assign, readonly) NSInteger interfaceOrientation;

- (instancetype)initWithWidthPt:(double)widthPt
                       heightPt:(double)heightPt
                          scale:(double)scale
                        widthPx:(NSInteger)widthPx
                       heightPx:(NSInteger)heightPx
           interfaceOrientation:(NSInteger)interfaceOrientation NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// Click-time single-point OS hit-test result from WDA's `FBActiveAppDetectionPoint.axElementWithPoint:`.
@interface TEAWDAHitTestResult : NSObject

@property (nonatomic, assign, readonly) pid_t pid;
@property (nonatomic, assign, readonly) int64_t windowContextID;
@property (nonatomic, copy, readonly, nullable) NSString *bundleId;

- (instancetype)initWithPid:(pid_t)pid
            windowContextID:(int64_t)windowContextID
                   bundleId:(nullable NSString *)bundleId NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// Active AX application entry carrying its resolved bundle ID, PID, and opaque AX element.
@interface TEAWDAAxAppEntry : NSObject

@property (nonatomic, copy, readonly) NSString *bundleId;
@property (nonatomic, assign, readonly) pid_t pid;
@property (nonatomic, strong, readonly) id axElement;

- (instancetype)initWithBundleId:(NSString *)bundleId
                             pid:(pid_t)pid
                       axElement:(id)axElement NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// Single-pass resolution of active foreground app, readiness state, fallback on-screen regular app
/// (when a SpringBoard modal alert temporarily demotes or drops the underlying app from `FocusedApplications`),
/// and any active external system alert entries (`ContactsUI.LimitedAccessPromptView`).
@interface TEAWDASnapshotContextResolution : NSObject

@property (nonatomic, assign, readonly, getter=isReady) BOOL ready;
@property (nonatomic, copy, readonly, nullable) NSString *activeBundleId;
@property (nonatomic, assign, readonly) pid_t activePid;
@property (nonatomic, strong, readonly, nullable) id activeAxElement;
@property (nonatomic, copy, readonly, nullable) NSString *detail;
@property (nonatomic, copy, readonly) NSArray<TEAWDAAxAppEntry *> *externalAlertEntries;
@property (nonatomic, strong, readonly, nullable) TEAWDAAxAppEntry *fallbackRegularApp;

- (instancetype)initWithReady:(BOOL)ready
               activeBundleId:(nullable NSString *)activeBundleId
                    activePid:(pid_t)activePid
              activeAxElement:(nullable id)activeAxElement
                       detail:(nullable NSString *)detail
         externalAlertEntries:(NSArray<TEAWDAAxAppEntry *> *)externalAlertEntries
           fallbackRegularApp:(nullable TEAWDAAxAppEntry *)fallbackRegularApp NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// Structured result of a non-blocking accessibility readiness check.
@interface TEAWDAReadinessResult : NSObject

@property (nonatomic, assign, readonly, getter=isReady) BOOL ready;
@property (nonatomic, copy, readonly, nullable) NSString *activeBundleId;
@property (nonatomic, copy, readonly, nullable) NSString *detail;

- (instancetype)initWithReady:(BOOL)ready
               activeBundleId:(nullable NSString *)activeBundleId
                       detail:(nullable NSString *)detail NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// Orientation-normalized native-resolution JPEG screenshot payload with header-parsed pixel dimensions.
@interface TEAWDACapturedJpeg : NSObject

@property (nonatomic, copy, readonly) NSData *data;
@property (nonatomic, assign, readonly) NSInteger widthPx;
@property (nonatomic, assign, readonly) NSInteger heightPx;

- (instancetype)initWithData:(NSData *)data
                     widthPx:(NSInteger)widthPx
                    heightPx:(NSInteger)heightPx NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// HTTP request bridged from WDA's `FBHTTPServer` (`RouteRequest`) into Swift route handlers.
@interface TEAWDAHttpRequest : NSObject

@property (nonatomic, copy, readonly) NSString *method;
@property (nonatomic, copy, readonly) NSString *path;
@property (nonatomic, copy, readonly) NSDictionary<NSString *, NSString *> *queryParams;
@property (nonatomic, copy, readonly) NSData *body;

- (instancetype)initWithMethod:(NSString *)method
                          path:(NSString *)path
                   queryParams:(NSDictionary<NSString *, NSString *> *)queryParams
                          body:(NSData *)body NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// HTTP response returned by Swift route handlers and applied to WDA's `RouteResponse`.
@interface TEAWDAHttpResponse : NSObject

@property (nonatomic, assign, readonly) NSInteger statusCode;
@property (nonatomic, copy, readonly) NSString *contentType;
@property (nonatomic, copy, readonly) NSDictionary<NSString *, NSString *> *extraHeaders;
@property (nonatomic, copy, readonly) NSData *body;

- (instancetype)initWithStatusCode:(NSInteger)statusCode
                       contentType:(NSString *)contentType
                      extraHeaders:(NSDictionary<NSString *, NSString *> *)extraHeaders
                              body:(NSData *)body NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

typedef TEAWDAHttpResponse * _Nonnull (^TEAWDAHttpRouteHandler)(TEAWDAHttpRequest *request);

/// Thin Objective-C façade over WDA's `FBHTTPServer` bound strictly to `127.0.0.1` with
/// `dispatch_get_main_queue()` serialization for regular routes and `standalone:YES` lock-free
/// background execution for `/screenshot`, `/landing`, and unknown-route 404 fallbacks.
@interface TEAWDAHttpServer : NSObject

@property (nonatomic, assign, readonly) uint16_t port;
@property (nonatomic, assign, readonly, getter=isRunning) BOOL running;

- (instancetype)initWithPort:(uint16_t)port NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

- (void)registerMethod:(NSString *)method
                  path:(NSString *)path
            standalone:(BOOL)standalone
               handler:(TEAWDAHttpRouteHandler)handler;

- (void)registerUnknownRouteHandler:(TEAWDAHttpRouteHandler)handler;

- (BOOL)startWithError:(NSError * _Nullable * _Nullable)error;
- (void)stop;

@end

/// Single Objective-C façade over embedded Appium `WebDriverAgentLib.framework` (v16.15.3)
/// without starting `FBWebServer`. Owns all low-level XCTest/AX device operations so Swift
/// runner code stays free of private-API reflection and `unsafeBitCast`.
@interface TEAWDABridge : NSObject

/// Configures `FBConfiguration.sharedInstance` and snapshot IPC bounds (`maxDepth`, `maxChildren`,
/// `maxArrayCount`) via WDA's `FBSetCustomParameterForElementSnapshot`.
+ (void)configureWithSnapshotMaxDepth:(NSInteger)maxDepth
                  snapshotMaxChildren:(NSInteger)maxChildren;

/// O(1) lock-screen check combining WDA's Darwin lockstate listener (`fb_isScreenLocked`)
/// and `UIApplication.sharedApplication.isProtectedDataAvailable`.
+ (BOOL)isScreenLocked;

/// Resolves logical/physical display metrics via WDA's `FBScreen` (`XCUIScreen.mainScreen`),
/// foreground `XCUIApplication.interfaceOrientation`, and `FBAdjustDimensionsForApplication`.
+ (nullable TEAWDADisplayMetrics *)displayMetricsWithKnownSnapshotSize:(CGSize)knownSnapshotSize
                                                             activePid:(pid_t)activePid
                                                                 error:(NSError * _Nullable * _Nullable)error;

/// Returns WDA's short element type name (`FBElementTypeTransformer.shortStringWithElementType:`).
+ (NSString *)shortElementTypeName:(XCUIElementType)elementType;

/// Resolves the current foreground application bundle ID. Preserves the underlying app identity
/// during SpringBoard modal alerts while reporting `com.apple.springboard` honestly on Home Screen.
+ (nullable NSString *)foregroundBundleId;

/// Performs an O(1) single-point OS hit-test at the SpringBoard portrait screen center
/// (`FBActiveAppDetectionPoint.axElementWithPoint:`) to detect whether SpringBoard is covering
/// the center of the screen (e.g. a non-demoting TCC system alert over a foreground app)
/// without walking SpringBoard's accessibility tree.
+ (BOOL)isSpringBoardCoveringCenter;

/// Non-blockingly checks whether `targetBundleId` (or the current foreground app when `nil`)
/// has completed cold start and registered its accessibility server, without ever reading
/// XCTest's blocking `automationSession` (60s `target session` hang).
+ (TEAWDAReadinessResult *)checkAccessibilityReadinessForTargetBundleId:(nullable NSString *)targetBundleId;

/// Resolves active entries, current foreground app (`bundleId`, `pid`, `axElement`), readiness check,
/// fallback on-screen regular app, and any foreground external system alert entries in a SINGLE pass.
+ (TEAWDASnapshotContextResolution *)resolveActiveSnapshotContext;

/// Non-blockingly probes whether an already-resolved active AX application element has registered
/// with the accessibility server (reusing the session ready-PID cache).
+ (BOOL)probeAccessibilityReadyForAxElement:(id)axElement
                                   bundleId:(NSString *)bundleId
                                        pid:(pid_t)pid
                                     detail:(NSString * _Nullable * _Nullable)outDetail
    NS_SWIFT_NAME(probeAccessibilityReady(forAxElement:bundleId:pid:detail:));

/// Records `(bundleId, pid, axElement)` as the last confirmed foreground regular application.
+ (void)recordForegroundBundleId:(NSString *)bundleId
                             pid:(pid_t)pid
                       axElement:(nullable id)axElement;

/// Evicts the cached last-foreground regular application (e.g. when confirmed on Home Screen).
+ (void)clearLastForeground;

/// Captures a deep AX hierarchy snapshot directly for an already-resolved `axElement`
/// without re-enumerating `activeApplications`.
+ (nullable id<XCUIElementSnapshot>)captureSnapshotForAxElement:(id)axElement
                                                       bundleId:(NSString *)bundleId
                                                            pid:(pid_t)pid
                                                        timeout:(NSTimeInterval)timeout
                                                          error:(NSError * _Nullable * _Nullable)error
    NS_SWIFT_NAME(captureSnapshot(forAxElement:bundleId:pid:timeout:));

/// Extracts WDA's stable element UID (`FBElementUtils.uidWithAccessibilityElement:`) from an
/// already-captured `XCUIElementSnapshot` without issuing any additional AX/XPC IPC.
+ (nullable NSString *)uidForSnapshot:(id<XCUIElementSnapshot>)snapshot
    NS_SWIFT_NAME(uidForSnapshot(_:));

/// Extracts the owning process PID from an already-captured `XCUIElementSnapshot` (`0` if unavailable).
+ (pid_t)processIdentifierForSnapshot:(id<XCUIElementSnapshot>)snapshot
    NS_SWIFT_NAME(processIdentifierForSnapshot(_:));

/// Captures SpringBoard's deep AX hierarchy snapshot directly via `FBXCAXClientProxy`
/// with a bounded AX timeout.
+ (nullable id<XCUIElementSnapshot>)captureSpringBoardSnapshotWithTimeout:(NSTimeInterval)timeout
                                                                    error:(NSError * _Nullable * _Nullable)error;

/// Performs a bounded single-point OS hit-test at a SpringBoard portrait logical point via WDA's
/// `FBActiveAppDetectionPoint.axElementWithPoint:` (`_XCT_requestElementAtPoint:`), returning the
/// hit element's `(pid, windowContextID, bundleId)` or `nil` when unavailable/timed out.
+ (nullable TEAWDAHitTestResult *)hitTestAtPortraitPoint:(CGPoint)point
                                             expectedPid:(pid_t)expectedPid
                                                 timeout:(NSTimeInterval)timeout;

/// Synthesizes a portrait-space pointer gesture (tap, hold, or drag/swipe) via WDA's
/// `XCUIApplication.fb_pressDragEventFromPoint:...` / typed `XCPointerEventPath` and
/// `FBXCTestDaemonsProxy.synthesizeEventWithRecord:error:`.
+ (BOOL)synthesizePointerGestureWithStartPoint:(CGPoint)startPoint
                                   hasEndPoint:(BOOL)hasEndPoint
                                      endPoint:(CGPoint)endPoint
                                 moveOffsetSec:(NSTimeInterval)moveOffsetSec
                                 liftOffsetSec:(NSTimeInterval)liftOffsetSec
                          interfaceOrientation:(NSInteger)interfaceOrientation
                                          name:(NSString *)name
                                         error:(NSError * _Nullable * _Nullable)error;

/// Types text (including `\n` and `XCUIKeyboardKeyDelete`) via WDA's `FBTypeText`.
+ (BOOL)typeText:(NSString *)text
     typingSpeed:(NSUInteger)typingSpeed
           error:(NSError * _Nullable * _Nullable)error;

/// Presses the hardware/system Home button via WDA's `XCUIDevice.fb_pressButton:@"home"`.
+ (BOOL)pressHomeWithError:(NSError * _Nullable * _Nullable)error;

/// Captures an orientation-normalized native-resolution JPEG screenshot via WDA's
/// `FBScreen` + `FBScreenshot` + `FBImageProcessor`, reading EXIF orientation and pixel
/// dimensions in a single `ImageIO` pass.
+ (nullable TEAWDACapturedJpeg *)captureJpegScreenshotWithQuality:(CGFloat)compressionQuality
                                                          timeout:(NSTimeInterval)timeout
                                                            error:(NSError * _Nullable * _Nullable)error;

/// Writes UTF-8 plaintext to `UIPasteboard.generalPasteboard` via WDA's `FBPasteboard`.
+ (BOOL)setClipboardText:(NSString *)text
                   error:(NSError * _Nullable * _Nullable)error;

/// Opens a URL in its default handler via WDA's `XCUIDevice.fb_openUrl:error:`.
+ (BOOL)openUrl:(NSString *)url
          error:(NSError * _Nullable * _Nullable)error;

/// Terminates the application identified by `bundleId` inside a bounded
/// `FBXCAXClientProxy.withApplicationStateTimeout:` scope and clears cached PID readiness.
+ (BOOL)terminateApplicationWithBundleId:(NSString *)bundleId
                                 timeout:(NSTimeInterval)timeout
                                   error:(NSError * _Nullable * _Nullable)error;

/// Clears in-memory session caches (confirmed-ready PIDs, `pid -> bundleId` cache, and
/// last-foreground state; called on `/landing`).
+ (void)resetCachedReadinessState;

@end

NS_ASSUME_NONNULL_END
