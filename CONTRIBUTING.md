# Contributing

English | [简体中文](./CONTRIBUTING.zh-CN.md)

Issues and pull requests are welcome.

## Reporting issues

Please include:

- The DSH version, Node.js version and operating system.
- Steps to reproduce, with the actual and the expected result.
- Relevant logs. **Remove tokens, authorization codes, and sensitive values such as `state` and `code_challenge` in authorization URLs before submitting.**

Do not report security issues publicly. Email the maintainer instead: sunyuheng01@baidu.com.

## Submitting code

1. Fork the repository and branch from `master`.
2. Keep each change focused on one purpose, without unrelated formatting or refactoring.
3. Add tests for new or changed behavior. `npm run lint` and `npm test` must pass.
4. Do not add runtime dependencies unless truly necessary, and explain why in the PR.
5. Commit messages may be in Chinese or English. Describe the actual behavior change.

## Code conventions

- ESM modules, Node.js 20 or later, no build step.
- Statements end with semicolons, `if`/`for` bodies use braces, lines are at most 120 characters. `npm run lint` checks this.
- Service-specific defaults live only in `lib/constants.js`. Other modules must not hard-code service addresses.
- Logs and error messages must not contain access tokens, refresh tokens, authorization codes or PKCE verifiers.
- Validate external input (network responses, callback parameters). Network failures use `AiqichaAuthError` with a stable error code and do not pass through low-level details.

## License

By contributing, you agree that your contribution is licensed under Apache-2.0.
