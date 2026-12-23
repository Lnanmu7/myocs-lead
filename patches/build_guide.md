# 从原版 v0.3.2 构建 MyOCS! Lead

1. 反编译原版 APK：
   ```sh
   apktool d -f -o decoded MyOCS_0.3.2.apk
   ```
2. 覆盖看课脚本：
   ```sh
   cp patches/boot.js decoded/assets/flutter_assets/assets/watch/boot.js
   ```
3. 修改包名（与原版共存所需）：
   - `decoded/AndroidManifest.xml` 的 `package` → `com.lead.myocs`
   - `com.anlanas.myocs.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` → `com.lead.myocs....`
   - `com.anlanas.myocs.fileprovider` → `com.lead.myocs.fileprovider`
   - `com.anlanas.myocs.androidx-startup` → `com.lead.myocs.androidx-startup`
   - activity/service 的完整类名保持 `com.anlanas.myocs.*` 不变
   - `android:label` 改为 `MyOCS! Lead`
   - `decoded/apktool.yml` 的 `versionCode` 递增
4. 应用 Smali 修复：见 `patches/smali-ym.md`。
5. 打包、对齐、签名：
   ```sh
   apktool b --use-aapt2 decoded -o build-unsigned.apk
   zipalign -f -p 4 build-unsigned.apk build-aligned.apk
   KS_PATH=/path/to/your.keystore KS_ALIAS=youralias KS_PASS=... KEY_PASS=... \
     apksigner sign --ks "$KS_PATH" --ks-key-alias "$KS_ALIAS" \
       --ks-pass env:KS_PASS --key-pass env:KEY_PASS \
       --out MyOCS_Lead-signed.apk build-aligned.apk
   ```
6. 验证：`apksigner verify --verbose MyOCS_Lead-signed.apk`。
