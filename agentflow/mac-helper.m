#import <Cocoa/Cocoa.h>
#include <sys/wait.h>
#include <spawn.h>
#include <signal.h>
#include <unistd.h>
extern char **environ;

// 独立原生入口承担授权归属，不借用桌面应用或通用解释器的身份。
static NSString *canonical(NSString *value) {
    return [[value stringByStandardizingPath] stringByResolvingSymlinksInPath];
}

static NSDictionary *readJSON(NSString *file) {
    NSData *data = [NSData dataWithContentsOfFile:file];
    return data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
}

static int authorize(NSDictionary *request) {
    NSString *root = canonical(request[@"projectRoot"]);
    if (!root.length) return 64;
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    [NSApp activateIgnoringOtherApps:YES];
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.title = @"AgentFlow 项目目录授权";
    panel.message = [NSString stringWithFormat:@"请选择项目目录：%@。仅授权此项目，不需要完全磁盘访问权限。", root];
    panel.prompt = @"授权此项目";
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.allowsMultipleSelection = NO;
    panel.directoryURL = [NSURL fileURLWithPath:[root stringByDeletingLastPathComponent]];
    if ([panel runModal] != NSModalResponseOK) return 77;
    NSURL *url = panel.URL;
    if (![canonical(url.path) isEqualToString:root]) {
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = @"未选择当前项目";
        alert.informativeText = @"未保存任何授权。请重新打开授权入口并选择正确项目目录。";
        [alert runModal];
        return 77;
    }
    NSError *error = nil;
    NSData *bookmark = [url bookmarkDataWithOptions:NSURLBookmarkCreationWithSecurityScope
                     includingResourceValuesForKeys:nil relativeToURL:nil error:&error];
    if (!bookmark) { fprintf(stderr, "目录书签创建失败\n"); return 78; }
    NSDictionary *payload = @{ @"projectRoot": root, @"bookmark": [bookmark base64EncodedStringWithOptions:0],
                               @"helperVersion": request[@"helperVersion"] ?: @"" };
    NSString *output = request[@"authorizationFile"];
    if (![canonical([output stringByDeletingLastPathComponent]) isEqualToString:[root stringByAppendingPathComponent:@"data"]]) return 64;
    [[NSFileManager defaultManager] createDirectoryAtPath:[output stringByDeletingLastPathComponent]
         withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions:@0700} error:&error];
    NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:&error];
    if (![data writeToFile:output options:NSDataWritingAtomic error:&error]) return 78;
    [[NSFileManager defaultManager] setAttributes:@{NSFilePosixPermissions:@0600} ofItemAtPath:output error:nil];
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"项目目录授权已保存";
    alert.informativeText = @"返回 Codex 后可继续验证独立执行器的真实读写权限。";
    [alert runModal];
    return 0;
}

static int guard(NSString *file) {
    NSDictionary *spec = readJSON(file);
    if (![spec isKindOfClass:[NSDictionary class]]) return 64;
    NSString *root = canonical(spec[@"cwd"]);
    NSDictionary *authorization = spec[@"authorization"];
    if (![authorization isKindOfClass:[NSDictionary class]]) authorization = nil;
    NSURL *url = nil;
    BOOL opened = NO;
    if ([authorization[@"projectRoot"] isEqualToString:root]
        && [authorization[@"helperVersion"] isEqualToString:spec[@"helperVersion"]]) {
        NSData *data = [[NSData alloc] initWithBase64EncodedString:authorization[@"bookmark"] options:0];
        BOOL stale = NO;
        url = data ? [NSURL URLByResolvingBookmarkData:data options:NSURLBookmarkResolutionWithSecurityScope
                         relativeToURL:nil bookmarkDataIsStale:&stale error:nil] : nil;
        if (stale || ![canonical(url.path) isEqualToString:root]) url = nil;
        if (url) opened = [url startAccessingSecurityScopedResource];
    }
    // 书签缺失时仍启动只读预检，由同一实际上下文报告权限错误，绝不弹出自动授权。
    NSString *python = spec[@"guardianPython"];
    NSString *script = spec[@"guardianFile"];
    if (!python.length || !script.length) return 64;
    setenv("AGENTFLOW_NATIVE_HOST_PID", [[NSString stringWithFormat:@"%d", getpid()] UTF8String], 1);
    const char *args[] = { python.UTF8String, "-X", "utf8", "-B", script.UTF8String, "guard", file.UTF8String, NULL };
    pid_t child = 0;
    int error = posix_spawn(&child, python.UTF8String, NULL, NULL, (char *const *)args, environ);
    if (error) return 78;
    int status = 0;
    while (waitpid(child, &status, 0) < 0) { if (errno != EINTR) return 78; }
    if (opened) [url stopAccessingSecurityScopedResource];
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc == 3 && strcmp(argv[1], "guard") == 0) return guard(@(argv[2]));
        if (argc == 3 && strcmp(argv[1], "authorize") == 0) return authorize(readJSON(@(argv[2])));
        if (argc == 1) {
            NSString *directory = [[NSBundle mainBundle].bundlePath stringByDeletingLastPathComponent];
            return authorize(readJSON([directory stringByAppendingPathComponent:@"authorization-request.json"]));
        }
        return 64;
    }
}
