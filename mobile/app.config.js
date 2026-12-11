// Builds on app.json. With APP_VARIANT=test (the "test" profile in eas.json)
// it makes "Papper Test": a separate app that installs next to the real one,
// carries a TEST badge on its icon, and may talk to the plain-http test stack
// on the Mac (see scripts/test-stack.sh). Every other build is unchanged.
module.exports = ({ config }) => {
  if (process.env.APP_VARIANT !== 'test') return config;

  const icon = './assets/images/logo-test.png';
  return {
    ...config,
    name: 'Papper Test',
    scheme: 'papper-test',
    icon,
    ios: { ...config.ios, bundleIdentifier: `${config.ios.bundleIdentifier}.test` },
    android: {
      ...config.android,
      package: `${config.android.package}.test`,
      adaptiveIcon: { ...config.android.adaptiveIcon, foregroundImage: icon },
    },
    plugins: config.plugins.map((plugin) => {
      const name = Array.isArray(plugin) ? plugin[0] : plugin;
      if (name === 'expo-build-properties') {
        return ['expo-build-properties', { android: { usesCleartextTraffic: true } }];
      }
      if (name === 'expo-splash-screen') {
        return [name, { ...plugin[1], image: icon }];
      }
      return plugin;
    }),
  };
};
