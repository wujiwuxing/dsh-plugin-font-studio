# 字体工作室 · dsh-plugin-font-studio

给 DeepSeek Harness 的独立排版插件：打开「设置 → 字体工作室」，分别设置 **正文 / 代码 / 终端** 三个角色的字体族与字号，并统一管理**文字颜色**（五级文字颜色、深色单独设置、从壁纸莫奈取色 6 种方案）。带实时预览与一键恢复默认。

作者：**无纪** · 许可：[MIT](LICENSE)

## 安装

- **Git 地址（推荐）**：DSH → 设置 → 插件 → 安装插件，填入 `https://github.com/wujiwuxing/dsh-plugin-font-studio`；或命令行 `dsh plugin add https://github.com/wujiwuxing/dsh-plugin-font-studio`。安装后启用，刷新页面即可。
- **本地目录**：把本目录作为 bundle 安装（安装源填本目录的绝对路径），启用后刷新页面。
- 本插件尚未发布到 npm，请用 Git 地址或本地目录安装。

## 截图

![字体与字号设置](assets/screenshot-fonts.png)

![文字颜色与莫奈取色](assets/screenshot-colors.png)

## 功能

### 字体族与字号

- **三个角色**：正文（text）、代码（code）、终端（terminal），互不影响。
- **字体族**：可搜索的本机字体下拉列表（数据来自宿主查询本机已安装字体族：Windows GDI+ 族表 `System.Drawing.FontFamily.Families`，失败时回退注册表并清洗成族名），首项「系统默认（不指定）」。聚焦或点击输入框展开列表，键入关键字即时过滤（最多显示前 300 条，超出时提示总数）；支持鼠标点选，也支持键盘 `↑` `↓` `Home` `End` 移动高亮、`Enter` 选定、`Esc` 收起。列表里找不到的字体可直接输入族名，回车或点「使用自定义字体"…"」提交（CSS `font-family` 写法，如 `"Microsoft YaHei", sans-serif` 或单个族名）。**失焦、Tab 或 Esc 只是取消搜索，不会写入**。读取中显示「正在读取本机字体…」，失败时给出原因和「重试」按钮，仍可手动输入。
- **字号**：正文 10–22 px（默认 14）、代码 10–16 px（默认 11）、终端 10–20 px（默认 13）；到达上下限时对应按钮禁用。
- **实时预览**：用当前选择渲染正文、代码块与终端样例，改完即刻可见。
- **恢复默认**：顶栏「全部恢复默认」一键把三个字体族清空（跟随系统）并把字号还原为 14 / 11 / 13；每个角色块里也有各自的「恢复默认」（只对该角色改动过的项写回）。
- **提示**：每次写入后底部弹出提示条（成功/失败，5 秒后自动消失，可手动关闭），读取区域带 `aria-live`。
- **主题跟随**：读取并写入 DSH 的 `theme` 服务（`setFontFamily` / `setFontSize`），持久化走 DSH 自己的设置；订阅 `theme/change`，外部改了也能同步回来。主题服务刚启动尚未就绪时控件禁用并显示说明，最长轮询等待约 6 秒，就绪后自动恢复。

### 文字颜色

- **五个角色**：主要文字（primary）、次要文字（secondary）、三级文字（tertiary）、说明文字（caption）、弱化文字（dimmed）。改完立即应用到整个界面对应的 `--dsw-alias-label-primary`、`--dsw-alias-label-secondary`、`--dsw-alias-label-tertiary`、`--dsw-alias-label-caption`、`--dsw-alias-label-dimmed`、`--dsw-alias-label-primary-dimmed` 六个令牌。
- **颜色选择器**：每个角色一个原生 `<input type="color">`，显示当前生效的颜色；没有手动改过的角色显示从主题读到的官方默认值（回退表见 `client.js` 的 `OFFICIAL_FALLBACK`）。
- **深色单独设置**：关闭时浅色 / 深色主题共用同一颜色；开启时同一角色出现两个色块，可分别为浅色主题与深色主题各设一色（只设一侧时另一侧沿用主题默认色）。
- **从壁纸莫奈取色**：打开开关后，读取壁纸引擎当前选中的壁纸，取它的预览图 / 画面主色（64×64 采样，4 bit 通道直方图众数），再按莫奈配色算法推导五级文字颜色（浅色 / 深色各一套），通过 DSH `theme.overrideTokens('font-studio-text', …)` 覆盖上述六个令牌。取色方案有六种：标准取色 `tonal_spot`、鲜活 `vibrant`、表现力 `expressive`、还原 `fidelity`、中性 `neutral`、单色 `monochrome`。
- **取色开启时锁定手动颜色**：开关打开期间，颜色选择器禁用并提示「已开启从壁纸取色，手动颜色被锁定」；「恢复默认颜色」也禁用，关闭开关后恢复手动设置。
- **取色失败提示**：壁纸引擎未选中壁纸 / 壁纸不在清单里 / 预览图或文件丢失时，显示原因和「重新取色」按钮；壁纸引擎未安装或不可用时也能改用手动颜色。
- **恢复默认颜色**：清空手动设置并撤掉本插件发布的令牌覆盖层，回到主题默认颜色。

## 入口

账号菜单 → 设置（弹窗）→ 左侧导航「字体工作室」（带图标，位于列表靠后）。

## 数据与隐私

所有路由挂在本地 Harness web 服务器上，带同源 / 受信 Host 校验；不联网、不上传。

| 路由 | 方法 | 作用 |
| --- | --- | --- |
| `/font-studio/fonts` | GET | 只读列举本机字体族（GDI+ 为主，注册表回退），内存缓存 60 秒，返回 `{ ok: true, fonts: string[], count }`。非 GET → 405。 |
| `/font-studio/state` | GET / PUT | 读取 / 整体替换文字颜色设置（`{ version, themeColors, themeDarkSeparate, textColorFromWallpaper, monetVariant }`，JSON 体积上限 64 KB）。非 GET/PUT → 405，坏 JSON → 400。 |
| `/font-studio/wallpaper` | GET | 返回当前壁纸的元信息与可用性（`available`、`id`、`title`、`rev`、`imageUrl` 等，不含本机路径）；不修改壁纸引擎的任何文件。 |
| `/font-studio/wallpaper/image` | GET | 返回当前壁纸的预览图 / 画面字节（仅限光栅图片格式，按扩展名给 Content-Type，`Cache-Control: no-store`）。 |

- 字体设置写入 DSH 的 `theme` 配置（与官方外观 / 主题设置同一处），本插件不另存。
- 文字颜色设置保存在 `~/.dsh-font-studio/state.json`（Windows：`C:\Users\<用户名>\.dsh-font-studio\state.json`），由宿主路由原子写入（先写临时文件再改名）；删除该文件即回到默认。读取失败时界面显示原因并可重试。
- 壁纸取色的数据来源：`~/.dsh-wallpaper-engine/config.json`（当前壁纸 id）→ 壁纸引擎缓存清单 `~/.dsh-wallpaper-engine/cache/inventory-index.json` → 该壁纸的预览图 / 文件。仅在本地读文件，取色在浏览器端用 canvas 完成。
- 关闭 / 卸载插件后：字体设置仍保留在 DSH 的主题配置中；文字颜色状态文件与壁纸引擎设置不受影响；插件设置面板消失。

## 结构

| 文件 | 作用 |
| --- | --- |
| `index.js` | 宿主端：注册四条路由（字体 / 状态 / 壁纸信息 / 壁纸图片），枚举并清洗本机字体，读写状态文件，解析壁纸引擎配置。 |
| `client.js` | 浏览器端：`__ModuleLoader__` 模块，注册 `settings.section` 与 `settings.section.icon` 槽位，内含中英文文案、莫奈取色算法与样式。 |
| `locale/zh.json` / `locale/en.json` | 插件元信息（标题、描述）。 |
| `cordis.patch.yml` | bundle 补丁：插入 `font-studio` 插件行。 |
| `icon.svg` | 插件图标。 |

## 开发

- 纯 ESM，零运行时依赖（宿主只用 Node 内置模块；客户端只用 `require('react')`）。
- `node --check index.js && node --check client.js` 可做语法检查。
- 安装：把本目录作为 bundle 安装（`install_bundle` 指向本目录），启用后刷新页面，在设置左侧导航里看到「字体工作室」。
- 安装后的运行位置 `~/.dsh/profiles/<profile>/node_modules/dsh-plugin-font-studio` 是一个指向本目录的目录联接（Junction）：直接改工作区里的源码 / 样式即等于改运行副本，刷新页面即可加载新版本（宿主端 `index.js` 的改动需重启应用）。

## 从壁纸取色的来历

「文字颜色 + 从壁纸取色」最初是作为补丁加在壁纸引擎插件（`dsh-plugin-wallpaper-engine` / `-fonts`）上的；现在这整套能力已经迁入本插件（独立发布、独立更新），壁纸引擎的安装文件已恢复到原始版本，不再包含这些改动。壁纸引擎自己的「字体集 / 文字颜色」旧设置仍在它自己的界面里；两边的文字颜色设置互不相通，请以「字体工作室」的文字颜色为准。

## 作者与许可

- 作者：**无纪**
- 许可：MIT（见 [LICENSE](LICENSE)）
- 仓库：<https://github.com/wujiwuxing/dsh-plugin-font-studio>
