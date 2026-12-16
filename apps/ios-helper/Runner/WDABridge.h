#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <XCTest/XCTest.h>

NS_ASSUME_NONNULL_BEGIN

/// Logical and physical display metrics resolved from WDA's `FBScreen` / `XCUIScreen.mainScreen`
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

/// Error-path single-point OS hit-test result from WDA's `FBActiveAppDetectionPoint.axElementWithPoint:`.
@interface TEAWDAHitTestResult : NSObject

@property (nonatomic, assign, readonly) pid_t pid;
@property (nonatomic, assign, readonly) int64_t windowContextID;
@property (nonatomic, copy, readonly, nullable) NSString *bundleId;

- (instancetype)initWithPid:(pid_t)pid
            windowContextID:(int64_t)windowContextID
                   bundleId:(nullable NSString *)bundleId NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// Single-element live attribute probe returned by Apple AX `attributesForElement:`.
@interface TEAWDAElementProbe : NSObject

@property (nonatomic, assign, readonly, getter=isValid) BOOL valid;
@property (nonatomic, assign, readonly) BOOL hasIsVisible;
@property (nonatomic, assign, readonly, getter=isVisible) BOOL visible;
@property (nonatomic, assign, readonly) BOOL hasVisiblePoint;
@property (nonatomic, assign, readonly) CGPoint visiblePoint;
@property (nonatomic, assign, readonly) CGRect frame;
@property (nonatomic, assign, readonly) pid_t pid;
@property (nonatomic, assign, readonly) int64_t windowContextID;

+ (instancetype)invalidProbe;
- (instancetype)initWithValid:(BOOL)valid
                 hasIsVisible:(BOOL)hasIsVisible
                      visible:(BOOL)visible
              hasVisiblePoint:(BOOL)hasVisiblePoint
                 visiblePoint:(CGPoint)visiblePoint
                        frame:(CGRect)frame
                          pid:(pid_t)pid
              windowContextID:(int64_t)windowContextID NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// Active AX application entry carrying its bundle ID, PID, and opaque AX element.
@interface TEAWDAAxAppEntry : NSObject

@property (nonatomic, copy, readonly) NSString *bundleId;
@property (nonatomic, assign, readonly) pid_t pid;
@property (nonatomic, strong, readonly) id axElement;

- (instancetype)initWithBundleId:(NSString *)bundleId
                             pid:(pid_t)pid
                       axElement:(id)axElement NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// Single-pass foreground resolution pairing the active application with an optional underlying
/// regular application when a SpringBoard alert temporarily demotes it on iOS 26.
@interface TEAWDAForegroundResolution : NSObject

@property (nonatomic, strong, readonly, nullable) TEAWDAAxAppEntry *activeApp;
@property (nonatomic, strong, readonly, nullable) TEAWDAAxAppEntry *fallbackRegularApp;

- (instancetype)initWithActiveApp:(nullable TEAWDAAxAppEntry *)activeApp
               fallbackRegularApp:(nullable TEAWDAAxAppEntry *)fallbackRegularApp NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@end

/// Orientation-normalized native-resolution JPEG screenshot payload with pixel dimensions.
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

/// Thin Objective-C façade over WDA's `FBHTTPServer` bound strictly to `127.0.0.1`.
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

/// Thin stateless Objective-C isolation wall over embedded `WebDriverAgentLib` (v16.15.3).
/// Zero parallel PID/readiness caches; zero per-call `withAXTimeout:` wraps; startup-once
/// `AXTimeout = 4.0s` and `accessibilityDeadline = 1.0s`.
@interface TEAWDABridge : NSObject

+ (void)configureWithSnapshotMaxDepth:(NSInteger)maxDepth
                  snapshotMaxChildren:(NSInteger)maxChildren;

+ (BOOL)isScreenLocked;

+ (nullable TEAWDADisplayMetrics *)displayMetricsWithKnownSnapshotSize:(CGSize)knownSnapshotSize
                                                             activePid:(pid_t)activePid
                                                                 error:(NSError * _Nullable * _Nullable)error;

+ (NSString *)shortElementTypeName:(XCUIElementType)elementType;

+ (TEAWDAForegroundResolution *)resolveForegroundApp;
+ (nullable NSString *)foregroundBundleId;

+ (BOOL)checkAccessibilityReadinessForTargetBundleId:(nullable NSString *)targetBundleId
                                         outBundleId:(NSString * _Nullable * _Nullable)outBundleId
                                           outDetail:(NSString * _Nullable * _Nullable)outDetail;

+ (BOOL)checkResponsiveForPid:(pid_t)pid
                     bundleId:(NSString *)bundleId
                      timeout:(NSTimeInterval)timeout
                       detail:(NSString * _Nullable * _Nullable)outDetail;

+ (void)recordForegroundBundleId:(NSString *)bundleId
                             pid:(pid_t)pid
                       axElement:(nullable id)axElement;
+ (void)clearLastForeground;

+ (BOOL)isSpringBoardCoveringCenterWithPortraitWidthPt:(double)portraitWidthPt
                                      portraitHeightPt:(double)portraitHeightPt
    NS_SWIFT_NAME(isSpringBoardCoveringCenter(portraitWidthPt:portraitHeightPt:));

+ (NSArray<NSString *> *)springBoardNotificationBannerTexts;

+ (nullable id<XCUIElementSnapshot>)captureSnapshotForAxElement:(id)axElement
                                                       bundleId:(NSString *)bundleId
                                                          error:(NSError * _Nullable * _Nullable)error
    NS_SWIFT_NAME(captureSnapshot(forAxElement:bundleId:));

+ (nullable id<XCUIElementSnapshot>)captureSpringBoardSnapshotWithError:(NSError * _Nullable * _Nullable)error;

+ (nullable id)axElementForSnapshot:(id<XCUIElementSnapshot>)snapshot
    NS_SWIFT_NAME(axElementForSnapshot(_:));
+ (nullable NSString *)uidForSnapshot:(id<XCUIElementSnapshot>)snapshot
    NS_SWIFT_NAME(uidForSnapshot(_:));
+ (pid_t)processIdentifierForSnapshot:(id<XCUIElementSnapshot>)snapshot
    NS_SWIFT_NAME(processIdentifierForSnapshot(_:));
+ (int64_t)windowContextIDForSnapshot:(id<XCUIElementSnapshot>)snapshot
    NS_SWIFT_NAME(windowContextIDForSnapshot(_:));
+ (uint64_t)traitsForSnapshot:(id<XCUIElementSnapshot>)snapshot
    NS_SWIFT_NAME(traitsForSnapshot(_:));
+ (BOOL)isMainWindowForSnapshot:(id<XCUIElementSnapshot>)snapshot
    NS_SWIFT_NAME(isMainWindowForSnapshot(_:));
+ (BOOL)hasKeyboardFocusForSnapshot:(id<XCUIElementSnapshot>)snapshot
    NS_SWIFT_NAME(hasKeyboardFocusForSnapshot(_:));

+ (nullable TEAWDAElementProbe *)probeAttributesForAxElement:(id)axElement
                                                       error:(NSError * _Nullable * _Nullable)error
    NS_SWIFT_NAME(probeAttributes(forAxElement:));

+ (nullable TEAWDAHitTestResult *)hitTestAtPortraitPoint:(CGPoint)point
                                             expectedPid:(pid_t)expectedPid;

+ (BOOL)synthesizePointerGestureWithStartPoint:(CGPoint)startPoint
                                   hasEndPoint:(BOOL)hasEndPoint
                                      endPoint:(CGPoint)endPoint
                                 moveOffsetSec:(NSTimeInterval)moveOffsetSec
                                 liftOffsetSec:(NSTimeInterval)liftOffsetSec
                                          name:(NSString *)name
                                         error:(NSError * _Nullable * _Nullable)error;

+ (BOOL)typeText:(NSString *)text
           error:(NSError * _Nullable * _Nullable)error;

+ (BOOL)pressHomeWithError:(NSError * _Nullable * _Nullable)error;

+ (nullable TEAWDACapturedJpeg *)captureJpegScreenshotWithQuality:(CGFloat)compressionQuality
                                                          timeout:(NSTimeInterval)timeout
                                                            error:(NSError * _Nullable * _Nullable)error;

+ (void)setClipboardText:(NSString *)text;

+ (BOOL)openUrl:(NSString *)url
          error:(NSError * _Nullable * _Nullable)error;

+ (BOOL)terminateApplicationWithBundleId:(NSString *)bundleId
                                   error:(NSError * _Nullable * _Nullable)error;

@end

NS_ASSUME_NONNULL_END
