# magpie-plugin-yonghe

给 magpie 用的 **雍和AI（https://a.12300.top）** provider 插件。站点是 Sub2API 架构的 OpenAI 兼容网关。

## 做什么

1. **邮箱 + 密码登录**：换面板 JWT；刷新令牌一次一换，续期后自动写回，不会把账号刷成 `REFRESH_TOKEN_INVALID`。
2. **自动识别 key**：账号下已有的 key 全部复用，一把都没有才建一把 `magpie-1`（不重复建）。
3. **别名模型**：每把 key 的名称当作别名，模型显示成 `YH-<key名称>-<真实模型>`。请求时插件把别名还原成真实模型名，并换成该别名对应的 key，所以多分组（不同倍率/不同模型清单）可以同时出现。
4. **每日签到**：`GET /api/checkin/status` 查状态，`POST /api/checkin` 领取；用面板 JWT 鉴权。magpie 负责每天调一次。

## 登录方式

1. **浏览器登录（推荐）**：点一下会起一个独立的 Chrome/Edge 窗口，正常登录后插件用 CDP 取回 `auth_token`，窗口自动关掉。
2. **邮箱 + 密码**：本站没开 Turnstile，通常可以直接登录。
3. **网页令牌**：从浏览器 `localStorage.auth_token` 复制粘贴。
4. **API key**：能用模型，但签不了到。

## 安装

```bash
magpie plugin add github:KerwinZheung/magpie-plugin-yonghe
magpie plugin login yonghe
```

登录方式选「账号登录（邮箱 + 密码）」，插件会列出账号下所有 key 并生成模型。

也可以只填 API key，但**签到需要账号登录**——API key 调不了 `/api/checkin`。

## 模型命名

```
YH-<key名称>-<真实模型>     例如  YH-默认-gpt-5.6-sol
```

同名 key 用 `~<keyId>` 区分。

## 签到

- 已签过：`今日已签到（连续 N 天）`
- 签到成功：`签到成功，获得 X 额度`
- 站点没开签到（404）：`该站没有开启每日签到`，不会每天报错

## 上下文窗口

默认 200K。优先级：Magpie 单模型 > Magpie 整站 > 插件 contexts[真实模型名] > contextWindow > 200000。

在模型设置里直接修改，或执行（将 MODEL_ID 换成列表中的完整显示 ID）：

```powershell
magpie model context "yonghe/*" 300k
magpie model context "yonghe/MODEL_ID" 1m
magpie model spec "yonghe/MODEL_ID"
```

宿主未传窗口设置时，插件在构建模型列表时从 XDG_CONFIG_HOME（默认 ~/.config）下的 magpie/providers.json 只读提取本站 contexts。整站修改若仍显示旧值，请重新加载插件或重启 Magpie。设置不改变上游实际接受的最大长度。

## 说明

- 只做 provider 和签到，不改 magpie 的任何其它配置。
- key、JWT 由 magpie 的账号存储保管，插件只在请求时读取。
