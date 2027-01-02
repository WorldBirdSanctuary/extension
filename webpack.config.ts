import { basename, dirname, join } from "path";
import vm from "vm";

import ReactRefreshWebpackPlugin from "@pmmmwh/react-refresh-webpack-plugin";
import CopyWebpackPlugin from "copy-webpack-plugin";
import dotenv from "dotenv";
import ForkTsCheckerWebpackPlugin from "fork-ts-checker-webpack-plugin";
import ReactRefreshTypeScript from "react-refresh-typescript";
import webpack from "webpack";
import ZipWebpackPlugin from "zip-webpack-plugin";

import "webpack-dev-server";

class UnusedAssetsPlugin {
  apply(compiler: webpack.Compiler) {
    if (compiler.options.mode && compiler.options.mode !== "production") return;

    compiler.hooks.compilation.tap(
      "UnusedAssetsPlugin",
      (compilation: webpack.Compilation) => {
        compilation.hooks.processAssets.tap(
          {
            name: "UnusedAssetsPlugin",
            stage: webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_TRANSFER,
            before: ZipWebpackPlugin.name,
          },
          () => {
            if (compilation.compiler.isChild()) return;

            // Get all JS source code
            const jsSource = Object.entries(compilation.assets)
              .filter(
                ([name]) => name.endsWith(".js") && !name.endsWith(".map"),
              )
              .map(([, source]) => source.source().toString())
              .join("\n");

            // Find all asset modules and check if they're referenced in the final JS
            const unusedAssets = Array.from(compilation.modules)
              .filter((module) => /^asset(\/.+)?$/.test(module.type))
              .map((module) => module.buildInfo?.filename)
              .filter(
                (filename): filename is string =>
                  !!filename && !jsSource.includes(filename),
              );
            if (unusedAssets.length === 0) return;

            // Remove unused assets from the compilation
            unusedAssets.forEach((asset) => {
              compilation.deleteAsset(asset);
            });
            console.warn(
              [
                "",
                `UnusedAssetsPlugin: Removed ${unusedAssets.length} unused assets:`,
                ...unusedAssets.slice(0, 10).map((asset) => ` - ${asset}`),
                ...(unusedAssets.length > 10
                  ? [` ...and ${unusedAssets.length - 10} more`]
                  : []),
                "",
              ].join("\n"),
            );
          },
        );
      },
    );
  }
}

class JsonOutputPlugin {
  private entry: string;
  private name: string;
  private output: string;
  private options: Pick<webpack.EntryOptions, "publicPath">;

  constructor(options: {
    entry: string;
    output: string;
    options?: Pick<webpack.EntryOptions, "publicPath">;
  }) {
    this.entry = options.entry;
    this.name = `__json_output_plugin__${options.entry
      .replace(/[^a-zA-Z0-9]/g, "_")
      .replace(/^_+|_+$/g, "")
      .replace(/_+/g, "_")}`;
    this.output = options.output;
    this.options = options.options || {};
  }

  apply(compiler: webpack.Compiler) {
    compiler.hooks.make.tapAsync(
      "JsonOutputPlugin",
      (compilation, callback) => {
        // Create a child compiler for the JSON entry
        const childCompiler = compilation.createChildCompiler(
          "JsonOutputPlugin",
          {
            filename: this.name,
          },
          [
            new webpack.library.EnableLibraryPlugin("commonjs2"),
            new webpack.EntryPlugin(compiler.context, this.entry, {
              ...this.options,
              name: this.name,
              library: {
                type: "commonjs2",
              },
            }),
          ],
        );

        const error = (message: string) => {
          compilation.errors.push(new Error(message));
          callback();
        };

        // Run the child compiler
        childCompiler.runAsChild((err, _entries, childCompilation) => {
          if (err) {
            return error(
              `Error compiling JsonOutputPlugin entry: ${this.entry}\n${err}`,
            );
          }

          if (!childCompilation) {
            return error(
              `No compilation found for JsonOutputPlugin entry: ${this.entry}`,
            );
          }

          // Ensure the temporary asset doesn't propagate
          compilation.deleteAsset(this.name);

          // Get the source code for the temporary asset
          const source = childCompilation.assets[this.name]
            ?.source()
            .toString();
          if (!source) {
            return error(
              `No source found for JsonOutputPlugin entry: ${this.entry}`,
            );
          }

          // Execute the source in a VM to get the exported data
          const sandbox = { module: { exports: {} as Record<string, any> } };
          const context = vm.createContext(sandbox);
          try {
            vm.runInContext(source, context);
          } catch (vmErr) {
            return error(
              `Error executing JsonOutputPlugin entry: ${this.entry}\n${vmErr}`,
            );
          }

          // Get the default export
          const data = sandbox.module.exports.default;
          if (!data) {
            return error(
              `No default export found for JsonOutputPlugin entry: ${this.entry}`,
            );
          }

          // Emit the JSON file
          const json = JSON.stringify(data, null, 2);
          compilation.emitAsset(
            this.output,
            new webpack.sources.RawSource(json),
          );

          callback();
        });
      },
    );
  }
}

type Env = {
  [key: string]: true | string | Env;
};

const config = (env: Env): webpack.Configuration => {
  const isDev = !!env.WEBPACK_SERVE;
  const envVars = {
    ...dotenv.config({ path: "./.env" }).parsed,
    ...(isDev && dotenv.config({ path: "./.env.development" }).parsed),
  };

  return {
    // Set the mode based on the environment
    mode: isDev ? "development" : "production",
    devtool: isDev ? "cheap-module-source-map" : "source-map",
    // Create a development server (using https to allow chat connection)
    devServer: {
      open: true,
      hot: true,
      server: {
        type: "https",
      },
      client: {
        overlay: {
          errors: true,
          warnings: true,
          // No overlay for runtime errors, like chat connections being killed
          runtimeErrors: false,
        },
      },
    },
    // Don't watch node_modules in development (too many files)
    // FIXME: https://github.com/TypeStrong/fork-ts-checker-webpack-plugin/issues/859
    watchOptions: {
      ignored: /node_modules/,
    },
    // We need three entry points, and three outputs w/ html
    entry: {
      panel: "./src/template.html?entry=./pages/panel/index.tsx",
      mobile: "./src/template.html?entry=./pages/panel/index.tsx",
      video_overlay: "./src/template.html?entry=./pages/overlay/index.tsx",
    },
    plugins: [
      // Output JSON data that the frontend consumes remotely at runtime
      new JsonOutputPlugin({
        entry: "./src/data/json.ts",
        output: "static/birds.json",
        options: {
          publicPath: envVars.REACT_APP_API_BASE_URL?.replace(/\/*$/, "/"),
        },
      }),
      // Include the public directory
      new CopyWebpackPlugin({
        patterns: [{ from: "public", to: "." }],
      }),
      // Load environment variables as a single object
      new webpack.DefinePlugin({
        "process.env": JSON.stringify(envVars),
      }),
      // Enforce type checking on a separate process
      new ForkTsCheckerWebpackPlugin(),
      // Remove any unused assets after code optimization
      new UnusedAssetsPlugin(),
      // Enable react hot reloading in development
      isDev &&
        new ReactRefreshWebpackPlugin({
          overlay: false,
          // HTML entries end in `?entry=*.tsx`, which would match the default include
          exclude: [/node_modules/i, /\.html\?/i],
        }),
      // Zip the build for easy distribution
      !isDev &&
        new ZipWebpackPlugin({
          filename: "build.zip",
        }),
    ].filter(Boolean),
    output: {
      path: join(process.cwd(), "build"),
      filename: isDev
        ? "static/js/[name].js"
        : "static/js/[name].[contenthash:8].js",
      chunkFilename: isDev
        ? "static/js/[name].chunk.js"
        : "static/js/[name].[contenthash:8].chunk.js",
      cssFilename: isDev
        ? "static/css/[name].css"
        : "static/css/[name].[contenthash:8].css",
      cssChunkFilename: isDev
        ? "static/css/[name].chunk.css"
        : "static/css/[name].[contenthash:8].chunk.css",
      assetModuleFilename: "static/media/[name].[hash][ext]",
      publicPath: isDev ? "auto" : "./",
      clean: !isDev,
      // Name each HTML page after its entry, not the template file
      htmlFilename: "[runtime].html",
    },
    // Ensure compatibility based on browserslist
    target: "browserslist",
    // Enable Webpack's native CSS + HTML support
    experiments: {
      css: true,
      html: true,
    },
    // Setup loaders for all our file types
    module: {
      parser: {
        html: {
          // Inject the entry's script (from `?entry=`) and env vars into the template
          template: (source, { resource }) => {
            const entry = new URLSearchParams(resource.split("?")[1]).get(
              "entry",
            );
            if (!entry) {
              throw new Error(`Missing ?entry= for HTML template: ${resource}`);
            }

            return source
              .replace("%REACT_APP_ENTRY_POINT%", entry)
              .replace(
                "%REACT_APP_CHUNK_NAME%",
                // Suffixed as chunk names can't reuse an entry name (e.g. `panel`)
                `${basename(dirname(entry))}-app`,
              )
              .replace(
                "%REACT_APP_API_BASE_URL%",
                envVars.REACT_APP_API_BASE_URL ?? "",
              );
          },
        },
      },
      rules: [
        // Load typescript
        {
          test: /\.tsx?$/,
          exclude: /node_modules/,
          use: {
            loader: "ts-loader",
            options: {
              getCustomTransformers: () => ({
                before: [isDev && ReactRefreshTypeScript()].filter(Boolean),
              }),
              transpileOnly: true,
            },
          },
        },
        // Load tailwind
        {
          test: /\.css$/i,
          exclude: /node_modules/,
          use: {
            loader: "postcss-loader",
            options: {
              postcssOptions: {
                plugins: [["@tailwindcss/postcss", { optimize: true }]],
              },
              sourceMap: true,
            },
          },
          type: "css",
        },
        // Load images
        {
          test: /\.(png|jpe?g|gif|svg)$/i,
          exclude: new RegExp(
            join("src", "assets", "birds").replace(/\\/g, "\\\\"),
          ),
          type: "asset",
        },
        // Load ambassador images
        {
          test: /\.(png|jpe?g)$/,
          include: new RegExp(
            join("src", "assets", "birds").replace(/\\/g, "\\\\"),
          ),
          type: "asset",
          generator: {
            filename: "static/media/birds/[name].[contenthash][ext]",
          },
          use: [
            {
              loader: "webpack-image-resize-loader",
              options: {
                width: 550,
              },
            },
          ],
        },
      ],
    },
    resolve: {
      extensions: [".tsx", ".ts", ".jsx", ".js"],
    },
    optimization: {
      minimize: !isDev && { html: { collapseWhitespace: "smart" } },
    },
  };
};

export default config;
