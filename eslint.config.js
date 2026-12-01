// 只启用与评审平台编码规范检查一致的规则，让问题在本地和 CI 里先暴露。
export default [
  {
    files: ['lib/**/*.js', 'test/**/*.js'],
    rules: {
      semi: ['error', 'always'],
      curly: ['error', 'all'],
    },
  },
  {
    // 行宽只约束源码，测试里的长断言不限制。
    files: ['lib/**/*.js'],
    rules: {
      'max-len': ['error', { code: 120, ignoreUrls: true }],
    },
  },
];
