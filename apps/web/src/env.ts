/**
 * 前端运行期配置（已彻底移除所有 Upstash 数据库密钥，全部数据读写均经服务端 BFF 鉴权代理）
 */
export const ENV = {
  clerkPublishableKey: (import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined)?.trim() ?? '',
};
