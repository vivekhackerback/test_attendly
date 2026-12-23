const { withAppBuildGradle, withProjectBuildGradle } = require('@expo/config-plugins');

const WINDOWS_LIB_CMAKE_SNIPPET = `
if (System.properties['os.name'].toLowerCase().contains('windows')) {
  subprojects { subproject ->
    subproject.plugins.withId('com.android.library') {
      subproject.android.externalNativeBuild.cmake.buildStagingDirectory = file("C:/cxx/\${subproject.name}")
    }
  }
}
`;

const WINDOWS_APP_CMAKE_ARGS_SNIPPET = `        if (System.properties['os.name'].toLowerCase().contains('windows')) {
            externalNativeBuild {
                cmake {
                    arguments "-DCMAKE_OBJECT_PATH_MAX=240"
                }
            }
        }`;

const WINDOWS_APP_CMAKE_SNIPPET = `    if (System.properties['os.name'].toLowerCase().contains('windows')) {
        externalNativeBuild {
            cmake {
                buildStagingDirectory = file("C:/cxx/app")
            }
        }
    }`;

/**
 * Shortens CMake's buildStagingDirectory and object paths on Windows so Ninja does not exceed 260 chars.
 */
function withWindowsCmakePath(config) {
  config = withProjectBuildGradle(config, (modConfig) => {
    if (!modConfig.modResults.contents.includes('externalNativeBuild.cmake.buildStagingDirectory')) {
      modConfig.modResults.contents += WINDOWS_LIB_CMAKE_SNIPPET;
    }
    return modConfig;
  });

  config = withAppBuildGradle(config, (modConfig) => {
    if (!modConfig.modResults.contents.includes('CMAKE_OBJECT_PATH_MAX')) {
      modConfig.modResults.contents = modConfig.modResults.contents.replace(
        /(buildConfigField\s+"String",\s+"REACT_NATIVE_RELEASE_LEVEL"[^\n]*)/,
        `$1\n${WINDOWS_APP_CMAKE_ARGS_SNIPPET}`
      );
    }
    if (!modConfig.modResults.contents.includes('buildStagingDirectory = file("C:/cxx/app")')) {
      modConfig.modResults.contents = modConfig.modResults.contents.replace(
        /(\n\s*androidResources\s*\{[\s\S]*?\n\s*\})/,
        `$1\n${WINDOWS_APP_CMAKE_SNIPPET}`
      );
    }
    return modConfig;
  });

  return config;
}

module.exports = withWindowsCmakePath;
