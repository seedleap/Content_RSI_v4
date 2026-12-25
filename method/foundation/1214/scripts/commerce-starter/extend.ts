// 本作自己的后端接口。返回 undefined 表示不是本作的路由，/api/base/ 归底座，不会传进来。
import declaration from '../../public/commerce.json' with { type: 'json' };
import type { ProjectHandler } from '../../_shared/project_runtime.ts';
import { createCommerce } from './commerce.ts';

export type Extension = (...args: Parameters<ProjectHandler>) => Promise<Response | undefined>;
// consume 列出买来就用掉的资产，如金币包。没列出的都是永久拥有。上线后不要改动已有资产的类别。
export const extend: Extension | undefined = createCommerce(declaration, { consume: [] });
