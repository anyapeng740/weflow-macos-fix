# WeFlow macOS 旧版修复记录

修复 WeFlow 旧版 macOS 应用（26.5.25 安装包 / 4.3.0 本地源码）的两个问题：

1. **启动或连接微信时数据库初始化失败**（错误码 `-101` / `-1000`）—— 根本原因是 `libwcdb_api.dylib` 里硬编码了 `2026-09-30 23:59:59` 的到期时间。
2. **导出聊天记录时语音转文字全部报 `Silk 解码失败`** —— 导出 worker 线程拿到的 Electron 资源路径不对，找不到 `silk.wasm` 和 `silk-wasm` 模块。

本仓库只包含补丁脚本和说明，不包含 WeFlow 的二进制或源码。

## 环境

- macOS arm64（本机 macOS 27.2.1，Apple Silicon）
- WeFlow 26.5.25（`/Applications/WeFlow.app`）
- 本地源码：`~/Documents/03-自我/感情/WeFlow`（`package.json` 版本 4.3.0，含本地修改）
- Node.js 24 / Python 3
- 微信 4.2.1

---

## 问题一：数据库初始化失败（-101 / -1000）

### 现象

- 启动后无法连接微信，`~/Library/Application Support/weflow/logs/wcdb.log` 反复出现：

  ```text
  [bootstrap] InitProtection rc=-101 ...
  [bootstrap] InitProtection failed finalCode=-101
  ```

- 或者在界面 / IPC 里返回 `错误码: -1000`。
- 时间点：2026-09-30 之后旧版开始出现，之前一直正常。

### 根因

`resources/wcdb/macos/universal/libwcdb_api.dylib` 中有两处日期检查，截止时间都是 **2026-09-30 23:59:59（本地时间）**：

| 位置 | 函数 | 文件偏移 | 到期行为 |
|---|---|---|---|
| 1 | `InitProtection` | `0x6cc4` | 返回 `-101` |
| 2 | `wcdb_init` | `0x6e30` | 返回 `-1000` |

`InitProtection` 的关键反汇编（arm64）：

```asm
6cb8: mov  w8, #0xa27f
6cbc: movk w8, #0x6abd, lsl #16     ; 0x6abda27f = 1790812799 = 2026-09-30 23:59:59 +08:00
6cc0: cmp  x0, x8                   ; x0 = time(NULL)
6cc4: b.le 0x6cd4                   ; 未到期 → 继续校验
6cc8: mov  w0, #-0x65               ; 到期 → 返回 -101
6ccc: ldp  x29, x30, [sp], #0x10
6cd0: ret
```

`wcdb_init` 里也有同样的时间比较，到期返回 `-1000`。

### 修复方式

#### 一键脚本（推荐）

```bash
# 只修安装包（默认 /Applications/WeFlow.app）
python3 scripts/patch-wcdb-expiry.py

# 同时修本地源码仓库里的 dylib
python3 scripts/patch-wcdb-expiry.py --source "$HOME/Documents/03-自我/感情/WeFlow"

# 只修源码仓库
python3 scripts/patch-wcdb-expiry.py --source-only --source "$HOME/Documents/03-自我/感情/WeFlow"
```

脚本做的事：

- 把两处到期分支 `B.LE` 改成无条件跳转，跳过失败路径：
  - `0x6cc4`：`8d 00 00 54` → `04 00 00 14`
  - `0x6e30`：`8d 06 00 54` → `34 00 00 14`
- 其余完整性校验保持不变。
- 修改后对 dylib 重新 ad-hoc 签名；修改安装包时还会对 app 整体重新签名（`codesign --force --deep --sign -`）。

#### 手动步骤

```bash
APP=/Applications/WeFlow.app
DYLIB="$APP/Contents/Resources/resources/wcdb/macos/universal/libwcdb_api.dylib"

# 1. 备份
cp "$DYLIB" "$DYLIB.bak"

# 2. 打补丁（两处 4 字节）
python3 - "$DYLIB" <<'PY'
import sys
p = sys.argv[1]
data = bytearray(open(p, 'rb').read())
for off, old, new in (
    (0x6cc4, b'\x8d\x00\x00\x54', b'\x04\x00\x00\x14'),
    (0x6e30, b'\x8d\x06\x00\x54', b'\x34\x00\x00\x14'),
):
    assert data[off:off+4] == old, (hex(off), data[off:off+4].hex())
    data[off:off+4] = new
open(p, 'wb').write(data)
PY

# 3. 重新签名
codesign --force --sign - "$DYLIB"
codesign --force --deep --sign - "$APP"

# 4. 验证
codesign --verify --deep --strict "$APP"
xxd -s 0x6cc4 -l 4 "$DYLIB"   # 应为 0400 0014
xxd -s 0x6e30 -l 4 "$DYLIB"   # 应为 3400 0014
```

### 用本地源码启动会生效吗？

**会。** 源码仓库里的 `resources/wcdb/macos/universal/libwcdb_api.dylib` 已经用同一脚本修复过。

开发模式（`npm run dev` 或 `npm run electron:dev`）下 `app.isPackaged` 为 `false`，`wcdbCore.getDllPath()` 会优先从 `<源码仓库>/resources/wcdb/macos/universal/libwcdb_api.dylib` 加载，所以修复会生效。

本机已用源码仓库的 Electron 直接加载该 dylib 验证：`InitProtection=0`、`wcdb_init=0`。

注意事项：

- 必须在源码仓库根目录启动（`resources` 路径按当前工作目录 / `app.getAppPath()` 解析）。
- 先退出已安装的 WeFlow，避免两个实例同时使用 `~/Library/Application Support/weflow` 下的配置和数据库。
- 如果终端环境里有 `ELECTRON_RUN_AS_NODE=1`，Electron 会以 Node 模式直接退出、看起来“启动没反应”。用：

  ```bash
  env -u ELECTRON_RUN_AS_NODE npm run dev
  ```

- `npm run build` / electron-builder 打包时会带上已经修好的 dylib。
- 如果执行了 `git checkout`、`git reset`、重新拉取源码，dylib 可能被还原，重新运行：

  ```bash
  python3 scripts/patch-wcdb-expiry.py --source-only --source "$HOME/Documents/03-自我/感情/WeFlow"
  ```

### 回滚

本机已经保留了备份：

- 原版 app：`~/Library/Application Support/weflow/backup/WeFlow-26.5.25-original.app`
- 原版源码 dylib：`~/Library/Application Support/weflow/backup/source/libwcdb_api.dylib.orig`
- 原配置：`~/Library/Application Support/weflow/WeFlow-config.json.bak-20261221`

恢复后重新执行 `codesign --force --deep --sign - /Applications/WeFlow.app` 即可。

---

## 问题二：导出时语音转文字失败（`Silk 解码失败`）

### 现象

聊天页里语音播放 / 转写正常，但导出 txt / html 等格式时，语音消息变成：

```text
[语音消息 - 转文字失败: Silk 解码失败]
```

### 根因

导出在 `worker_threads` 里执行（`dist-electron/exportWorker.js`）。旧版 26.5.25 传给 worker 的：

- `resourcesPath` = `.../Contents/Resources/resources`
- `appPath` = `.../Contents/Resources/resources`

而 `decodeSilkToPcm` 期望的是：

- `resourcesPath` = `.../Contents/Resources`（用来找 `app.asar.unpacked/node_modules/silk-wasm/lib/silk.wasm`）
- `appPath` = `.../Contents/Resources/app.asar`（用来 `createRequire` 加载 `silk-wasm` 模块）

路径错了一层，导致 `silk.wasm` 找不到、`require('silk-wasm')` 失败，所有语音都解码失败。

### 修复安装包（26.5.25）

```bash
npm install
node scripts/patch-voice-export.mjs
```

脚本会：

1. 备份 `app.asar` 和 `Info.plist` 到 `~/Library/Application Support/weflow/backup/voice-fix/`
2. 解包 `app.asar`
3. 修改 `dist-electron/exportWorker.js` 中两处 runtimeConfig：
   - `resourcesPath` → `dirname($.resourcesPath)`
   - `appPath` → `join(dirname($.resourcesPath), 'app.asar')`
   - `isPackaged` → 兜底 `true`
4. 按原有 unpack 目录重新打包 `app.asar`
5. 更新 `Info.plist` 里的 `ElectronAsarIntegrity` hash
6. 对 app 重新 ad-hoc 签名并校验

运行前需要先退出 WeFlow。

### 修复源码

源码里对应改了四处：

- `electron/main.ts`：三个导出 worker 的 `workerData` 增加 `isPackaged: app.isPackaged`
- `electron/exportWorker.ts`：用 `dirname(config.resourcesPath)` 得到 `Contents/Resources`，把 `resourcesPath` / `appPath` / `isPackaged` 传给 `exportService` 和 `chatService`
- `electron/services/exportService.ts`：`setRuntimeConfig` 增加并转发 `resourcesPath` / `appPath` / `isPackaged` 给 `chatService`
- `electron/services/chatService.ts`：`decodeSilkToPcm` 优先使用 runtimeConfig 的路径，并用 `createRequire(join(appPath, 'package.json'))('silk-wasm')` 加载模块

已通过 `npm run typecheck`。

### 验证

用包含语音的会话导出 txt，正常应输出：

```text
[语音转文字] ...
```

而不是 `[语音消息 - 转文字失败: Silk 解码失败]`。

---

## 附：常见问题

- **钥匙串弹窗**：修改并重签 app 后，macOS 可能再次询问 `weflow Safe Storage` 的钥匙串权限，点“始终允许”并输入 Mac 登录密码即可。
- **自动更新**：旧版 WeFlow 的自动更新指向 `hicccc77/WeFlow`，更新可能会覆盖补丁；升级前先备份。新版已改名为 WeFlow-Lite。
- **备份目录**：所有备份都在 `~/Library/Application Support/weflow/backup/` 下。
- **免责声明**：仅用于个人本地微信聊天记录导出修复。WeFlow 原项目遵循 CC BY-NC-SA 4.0；本仓库只提供补丁脚本和说明，不包含原项目代码或二进制。
