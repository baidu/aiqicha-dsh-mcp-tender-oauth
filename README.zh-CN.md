# aiqicha-dsh-mcp-tender-oauth

DeepSeek Harness（DSH）插件：通过 OAuth 授权登录，把「爱企查·招投标」MCP 服务接入 DSH。

接入后，模型可以直接检索招标、中标、采购意向与拟在建标讯，查看公告详情，并查询企业的招投标记录。服务端点为 `https://agent.aiqicha.com/mcp/aqc-tender`。

## 工作方式

插件使用 OAuth 2.0 授权码模式，PKCE 只用 S256，客户端通过动态注册（RFC 7591）获得 `client_id`，不需要事先申请密钥。

1. 在 DSH 里让模型调用 `aiqicha_tender_connect`，工具返回一个授权地址。
2. 在浏览器打开该地址，登录爱企查账号并同意授权。浏览器会跳回本机 `127.0.0.1` 的回调端口。
3. 插件换取令牌，把爱企查 MCP 服务注册到 DSH 的 MCP 管理器，之后模型即可使用其中的工具。
4. 访问令牌到期前，插件自动用刷新令牌更换。

在同一个 DSH profile 里，采用默认接入配置的企业工商、法律专家和招投标共用一次爱企查授权。任意一个插件授权后，其余已启用的插件自动连接。强制重新授权会更新共享账号，断开连接会同时清除共享授权。首次升级到共享授权版本时，需要在当前 profile 重新授权一次。自定义接入继续单独授权。

令牌只保存在 DSH 的凭据提供方里，不写入日志、工具返回值或本仓库。

## 提供的工具

| 工具 | 作用 |
|---|---|
| `aiqicha_tender_connect` | 发起授权，返回授权地址。已连接时不重复授权，传 `force: true` 可重新授权。 |
| `aiqicha_tender_status` | 查看连接状态：`disconnected`、`pending`、`connected`、`reauth-required`。 |
| `aiqicha_tender_disconnect` | 吊销令牌（尽力而为）、注销 MCP 服务并清除本地凭据。 |

`reauth-required` 表示刷新令牌已失效，需要重新调用 `aiqicha_tender_connect`。

## 配置

所有配置项都有默认值，一般不用改。需要时在 profile 的 patch 里覆盖。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `issuer` | `https://agent.aiqicha.com` | OAuth 授权服务地址 |
| `resource` | `https://agent.aiqicha.com/mcp/aqc-tender` | MCP 端点 |
| `clientName` | `DeepSeek Harness - 爱企查 MCP` | 动态注册时自报的客户端名 |
| `scope` | `mcp` | 申请的权限范围 |
| `serverName` | `aiqicha_tender` | 注册到 MCP 管理器的服务名 |
| `tokenRef` | `AIQICHA_TENDER_MCP_ACCESS_TOKEN` | 独立授权的访问令牌凭据引用前缀 |
| `callbackPort` | `0` | 本机回调端口。0 优先沿用上次端口，否则随机。非零使用独立授权 |
| `openBrowser` | `true` | 发起授权时是否尝试自动打开浏览器 |
| `authTimeoutMs` | `300000` | 等待用户授权的最长时间 |
| `refreshSkewSec` | `120` | 令牌到期前多少秒开始刷新 |
| `requestTimeoutMs` | `15000` | 单次网络请求超时 |

## 使用

插件还没有发布到 npm，目前从本地目录加载。

1. 克隆本仓库，在仓库目录安装依赖（需要联网）：

   ```bash
   cd aiqicha-dsh-mcp-tender-oauth
   npm install
   ```

   不装依赖时，DSH 会因找不到 `@deepseek-ai/schemastery` 报 `ERR_MODULE_NOT_FOUND`，插件启用失败。

2. 加载插件，二选一：

   - 桌面客户端：在插件页点「添加插件」，选择本仓库目录。
   - 命令行：写一个 patch 文件，`name` 用 `lib/index.js` 的绝对路径，启动 DSH 时用 `--patch` 引入。

     ```yaml
     # my.patch.yml
     - insert:
         - id: aiqicha-tender
           name: /绝对路径/aiqicha-dsh-mcp-tender-oauth/lib/index.js
     ```

     ```bash
     dsh web --patch ./my.patch.yml
     ```

3. 验证：让模型调用 `aiqicha_tender_status`，返回 `disconnected` 说明插件已加载、工具已注册；再调用 `aiqicha_tender_connect` 开始授权。

通过 npm 安装的方式待包发布后补充。

## 安全

- 只接受 `https` 地址，本机回环地址除外；授权服务的元数据与各端点都会校验。
- 回调服务只监听 `127.0.0.1`，只接受 `GET /callback`，`state` 不符的请求被拒绝且不会消耗授权。
- 授权码、令牌、PKCE 校验串不会出现在日志和错误信息里。
- 吊销令牌失败不影响本地清理。

## 开发

要求 Node.js 20 及以上。

```bash
npm install
npm test
```

测试使用 Node 自带的 `node:test`，授权服务由本机模拟，不访问外网。覆盖 PKCE、元数据发现、回调校验、完整授权流程、令牌刷新与轮换、`reauth-required`、断开连接，以及日志中不含敏感信息。

宿主 `@deepseek-ai/dsh` 需要 Node.js 24.9 及以上。

## 许可证

Apache-2.0，见 [LICENSE](./LICENSE)。
