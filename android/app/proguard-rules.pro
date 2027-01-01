# 家庭 AI 管家 release 混淆规则（isMinifyEnabled + isShrinkResources）
# Compose / WorkManager 等库自带 consumer rules，这里只补本项目需要的项。

# WorkManager 按类名从数据库恢复 Worker，混淆改名会导致已排期的
# 周期任务在升级后找不到类，必须保留类名与 (Context, WorkerParameters) 构造器。
-keep class * extends androidx.work.ListenableWorker {
    <init>(android.content.Context, androidx.work.WorkerParameters);
}

# Kotlin 协程/Compose 运行时反射与泛型签名
-keepattributes Signature, InnerClasses, EnclosingMethod
-keepattributes *Annotation*
-dontwarn kotlinx.coroutines.**
-dontwarn androidx.compose.**
-dontwarn androidx.work.**

# org.json 为 Android 框架类，不参与混淆，无需 keep；
# 本项目 JSON 均按 key 字符串解析，不依赖字段名反射。
