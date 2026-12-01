# aiqicha-dsh-mcp-tender-oauth

A DeepSeek Harness (DSH) plugin that connects the "Aiqicha Tender and Bidding" MCP service to DSH through OAuth sign-in.

Once connected, the model can search tender, award, procurement-intention and planned-project notices, read notice details, and look up a company's bidding records. The service endpoint is `https://agent.aiqicha.com/mcp/aqc-tender`.

## How it works

The plugin uses the OAuth 2.0 authorization code flow with PKCE (S256 only). The client obtains its `client_id` through dynamic client registration (RFC 7591), so no secret has to be applied for in advance.

1. In DSH, have the model call `aiqicha_tender_connect`. The tool returns an authorization URL.
2. Open the URL in a browser, sign in to your Aiqicha account and approve access. The browser is redirected back to a callback port on `127.0.0.1`.
3. The plugin exchanges the code for tokens and registers the Aiqicha MCP service with the DSH MCP manager. The model can then use its tools.
4. Before the access token expires, the plugin replaces it with the refresh token automatically.

The business, legal, and tender plugins share one Aiqicha authorization within a DSH profile when using their default connection settings. Authorize from any plugin and the other enabled plugins connect automatically. Forced authorization updates the shared account. Disconnecting clears the shared authorization. After upgrading, authorize once in the current profile. Custom connections continue to require separate authorization.

Tokens are stored only in the DSH credential provider. They never appear in logs, tool results or this repository.

## Tools

| Tool | Purpose |
|---|---|
| `aiqicha_tender_connect` | Starts authorization and returns the authorization URL. Does nothing if already connected; pass `force: true` to authorize again. |
| `aiqicha_tender_status` | Shows the connection state: `disconnected`, `pending`, `connected` or `reauth-required`. |
| `aiqicha_tender_disconnect` | Revokes the tokens (best effort), unregisters the MCP service and clears local credentials. |

`reauth-required` means the refresh token is no longer valid. Call `aiqicha_tender_connect` again.

## Configuration

Every option has a default, so you normally do not need to change anything. Override them in the profile patch when needed.

| Option | Default | Description |
|---|---|---|
| `issuer` | `https://agent.aiqicha.com` | OAuth authorization server |
| `resource` | `https://agent.aiqicha.com/mcp/aqc-tender` | MCP endpoint |
| `clientName` | `DeepSeek Harness - 爱企查 MCP` | Client name reported during dynamic registration |
| `scope` | `mcp` | Requested scope |
| `serverName` | `aiqicha_tender` | Service name registered with the MCP manager |
| `tokenRef` | `AIQICHA_TENDER_MCP_ACCESS_TOKEN` | Access token reference prefix in standalone mode |
| `callbackPort` | `0` | Local callback port. `0` prefers the previous port and falls back to a random port. A nonzero value uses standalone authorization |
| `openBrowser` | `true` | Whether to try to open the browser when authorization starts |
| `authTimeoutMs` | `300000` | Maximum time to wait for the user to authorize |
| `refreshSkewSec` | `120` | How many seconds before expiry the token is refreshed |
| `requestTimeoutMs` | `15000` | Timeout of a single network request |

## Usage

The plugin is not published to npm yet, so it is loaded from a local directory.

1. Clone this repository and install its dependencies (network access required):

   ```bash
   cd aiqicha-dsh-mcp-tender-oauth
   npm install
   ```

   Without the dependencies DSH cannot find `@deepseek-ai/schemastery`, fails with `ERR_MODULE_NOT_FOUND`, and the plugin is not enabled.

2. Load the plugin in one of two ways:

   - Desktop client: on the Plugins page click "Add plugin" and choose this repository directory.
   - Command line: write a patch file whose `name` is the absolute path of `lib/index.js`, and pass it with `--patch` when starting DSH.

     ```yaml
     # my.patch.yml
     - insert:
         - id: aiqicha-tender
           name: /absolute/path/to/aiqicha-dsh-mcp-tender-oauth/lib/index.js
     ```

     ```bash
     dsh web --patch ./my.patch.yml
     ```

3. Verify: ask the model to call `aiqicha_tender_status`. `disconnected` means the plugin is loaded and its tools are registered. Then call `aiqicha_tender_connect` to start authorization.

Installation through npm will be documented after the package is published.

## Security

- Only `https` URLs are accepted, except loopback addresses. The authorization server metadata and every endpoint are validated.
- The callback server listens on `127.0.0.1` only and accepts `GET /callback` only. A request with a mismatched `state` is rejected and does not consume the authorization.
- Authorization codes, tokens and PKCE verifiers never appear in logs or error messages.
- A failed revocation does not block local cleanup.

## Development

Requires Node.js 20 or later.

```bash
npm install
npm test
```

Tests use the built-in `node:test`, and the authorization server is simulated locally, so they do not reach the network. They cover PKCE, metadata discovery, callback validation, the full authorization flow, token refresh and rotation, `reauth-required`, disconnecting, and the absence of sensitive data in logs.

The host `@deepseek-ai/dsh` requires Node.js 24.9 or later.

## License

Apache-2.0. See [LICENSE](./LICENSE).
