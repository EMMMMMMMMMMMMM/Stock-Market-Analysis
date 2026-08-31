/**
 * Node 原生 TS 剥离模式下，前端源码内部的相对导入不带扩展名（Vite 习惯），
 * Node ESM 解析不了——此 resolve 钩子把相对导入自动补 .ts 后缀再解析
 */
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier)) {
    try {
      return await next(`${specifier}.ts`, context);
    } catch { /* 补后缀失败则按原说明符解析 */ }
  }
  return next(specifier, context);
}
