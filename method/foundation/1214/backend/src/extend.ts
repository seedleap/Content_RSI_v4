// 本作自己的后端接口。返回 undefined 表示不是本作的路由，/api/base/ 归底座，不会传进来。
// 不需要时保持原样。开启内购见 INTEGRATION.md 的“内购（按需）”。
import type { ProjectHandler } from '../../_shared/project_runtime.ts';

export type Extension = (...args: Parameters<ProjectHandler>) => Promise<Response | undefined>;
export const extend: Extension | undefined = undefined;
