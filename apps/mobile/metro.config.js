const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// Workspace packages are authored as ESM TypeScript and use `.js` specifiers
// so their emitted Node output remains standards-compliant. During native
// development Metro consumes those package sources directly, so resolve the
// matching TypeScript source before falling back to a real JavaScript file.
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (/^\.{1,2}\//.test(moduleName) && moduleName.endsWith(".js")) {
    try {
      return context.resolveRequest(
        context,
        moduleName.slice(0, -3),
        platform,
      );
    } catch {
      // Some workspace imports intentionally target real JavaScript files.
    }
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
