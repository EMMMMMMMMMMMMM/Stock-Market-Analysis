/** 注册 TS 相对导入解析钩子（node --import ./scripts/register-ts.mjs 使用） */
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));
