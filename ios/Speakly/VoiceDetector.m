#import <AVFoundation/AVFoundation.h>
#import <React/RCTBridgeModule.h>

@interface VoiceDetector : NSObject <RCTBridgeModule>
@property(nonatomic, strong) AVAudioRecorder *recorder;
@property(nonatomic, copy) NSString *previousCategory;
@property(nonatomic, copy) NSString *previousMode;
@property(nonatomic) AVAudioSessionCategoryOptions previousOptions;
@end

@implementation VoiceDetector

RCT_EXPORT_MODULE(VoiceDetector);

- (dispatch_queue_t)methodQueue
{
  return dispatch_get_main_queue();
}

- (void)startWithDuration:(NSTimeInterval)duration
                 resolver:(RCTPromiseResolveBlock)resolve
                 rejecter:(RCTPromiseRejectBlock)reject
{
  if (self.recorder != nil) {
    reject(@"ALREADY_RECORDING", @"A recording is already open.", nil);
    return;
  }
  AVAudioSession *session = AVAudioSession.sharedInstance;
  [session requestRecordPermission:^(BOOL granted) {
    dispatch_async(dispatch_get_main_queue(), ^{
      if (!granted) {
        reject(@"NO_PERMISSION", @"Microphone permission is required.", nil);
        return;
      }
      if (self.recorder != nil) {
        reject(@"ALREADY_RECORDING", @"A recording is already open.", nil);
        return;
      }
      self.previousCategory = session.category;
      self.previousMode = session.mode;
      self.previousOptions = session.categoryOptions;
      NSError *error = nil;
      if (![session setCategory:AVAudioSessionCategoryRecord mode:AVAudioSessionModeDefault options:0 error:&error] ||
          ![session setActive:YES error:&error]) {
        [self restoreAudioSession];
        reject(@"START_ERROR", @"Unable to enable the microphone.", error);
        return;
      }
      NSString *filename = [NSUUID.UUID.UUIDString stringByAppendingPathExtension:@"wav"];
      NSURL *url = [NSURL fileURLWithPath:[NSTemporaryDirectory() stringByAppendingPathComponent:filename]];
      NSDictionary *settings = @{
        AVFormatIDKey: @(kAudioFormatLinearPCM),
        AVSampleRateKey: @16000,
        AVNumberOfChannelsKey: @1,
        AVLinearPCMBitDepthKey: @16,
      };
      self.recorder = [[AVAudioRecorder alloc] initWithURL:url settings:settings error:&error];
      BOOL started = duration > 0 ? [self.recorder recordForDuration:duration] : [self.recorder record];
      if (!started) {
        self.recorder = nil;
        [self restoreAudioSession];
        reject(@"START_ERROR", @"Unable to start recording.", error);
        return;
      }
      resolve(@YES);
    });
  }];
}

- (void)restoreAudioSession
{
  if (self.previousCategory == nil) return;
  AVAudioSession *session = AVAudioSession.sharedInstance;
  [session setActive:NO withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation error:NULL];
  [session setCategory:self.previousCategory mode:self.previousMode options:self.previousOptions error:NULL];
  self.previousCategory = nil;
}

RCT_EXPORT_METHOD(startRecording:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
  [self startWithDuration:0 resolver:resolve rejecter:reject];
}

RCT_EXPORT_METHOD(startVoiceSample:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
  [self startWithDuration:5 resolver:resolve rejecter:reject];
}

- (void)finishRecording:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject
{
  if (self.recorder == nil) {
    reject(@"NOT_RECORDING", @"No recording was started.", nil);
    return;
  }
  NSURL *url = self.recorder.url;
  [self.recorder stop];
  self.recorder = nil;
  [self restoreAudioSession];
  NSError *error = nil;
  AVAudioFile *file = [[AVAudioFile alloc] initForReading:url error:&error];
  if (file == nil || file.length == 0) {
    reject(@"NO_AUDIO", @"No audio was recorded.", error);
    return;
  }
  resolve(@{
    @"localUri": url.path,
    @"durationMs": @((NSInteger)(file.length * 1000 / file.fileFormat.sampleRate)),
    @"gender": @"unknown",
    @"pitch": @0,
    @"confidence": @0,
    @"samples": @(file.length),
  });
}

RCT_EXPORT_METHOD(stopAndVerify:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
  [self finishRecording:resolve rejecter:reject];
}

RCT_EXPORT_METHOD(stopVoiceSample:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
  [self finishRecording:resolve rejecter:reject];
}

@end
