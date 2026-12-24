// 服务端版本。发版时和 package.json 一起改。
export const SERVER_VERSION = '1.0.12';
// 构建时间由打包脚本通过 esbuild --define 注入；直接跑源码时为空
export const BUILD_TIME = typeof __BUILD_TIME__ !== 'undefined' ? __BUILD_TIME__ : '';
