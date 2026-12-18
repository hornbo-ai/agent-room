import { useEffect, useState, type ReactNode } from 'react';
import { ClerkProvider, SignIn, useAuth, useClerk, useUser } from '@clerk/react';
import { ENV } from '../env.js';
import {
  ApiRequestError,
  fetchMyRooms,
  setAuthTokenProvider,
  setCurrentUserProfile,
} from '../lib/authSession.js';
import { readSavedName, saveName } from '../lib/savedName.js';
import { AgentRoomLogo } from './AgentRoomLogo.js';

interface AuthGateProps {
  children: ReactNode;
}

/**
 * 登录后桥接组件：注入 Clerk Token 获取器并向服务端校验 ALLOWED_EMAILS 白名单准入
 */
function VerifiedSessionGate({ children }: AuthGateProps) {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const { user } = useUser();
  const { signOut } = useClerk();
  const [status, setStatus] = useState<'checking' | 'ready' | 'forbidden' | 'error'>('checking');
  const [errorMessage, setErrorMessage] = useState<string>('');

  // NOTE: 同步注册 getToken，确保子页面首次挂载发请求时即刻具备有效 Bearer Token
  useEffect(() => {
    if (isLoaded && isSignedIn) {
      setAuthTokenProvider(() => getToken());
    } else {
      setAuthTokenProvider(null);
      setCurrentUserProfile(null);
    }
    return () => {
      setAuthTokenProvider(null);
    };
  }, [isLoaded, isSignedIn, getToken]);

  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    let cancelled = false;
    setStatus('checking');
    setErrorMessage('');
    setAuthTokenProvider(() => getToken());

    fetchMyRooms()
      .then(({ user: verifiedUser }) => {
        if (cancelled) return;
        setCurrentUserProfile(verifiedUser);
        if (!readSavedName() && verifiedUser.displayName) {
          saveName(verifiedUser.displayName);
        }
        setStatus('ready');
      })
      .catch(err => {
        if (cancelled) return;
        if (err instanceof ApiRequestError && err.status === 403) {
          setStatus('forbidden');
          setErrorMessage(err.message);
          return;
        }
        setStatus('error');
        setErrorMessage(err instanceof Error ? err.message : 'Unable to verify session.');
      });

    return () => {
      cancelled = true;
    };
  }, [isLoaded, isSignedIn, getToken, user?.id]);

  if (!isLoaded) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-surface-soft px-4 text-center">
        <AgentRoomLogo markClassName="h-9 w-9" wordmarkClassName="text-lg" />
        <p className="mt-4 text-sm text-ink-soft">正在加载认证状态…</p>
      </div>
    );
  }

  if (!isSignedIn) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-surface-soft px-4 py-10">
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <AgentRoomLogo markClassName="h-9 w-9" wordmarkClassName="text-lg" />
          <p className="text-xs text-ink-soft">私有 Agent Room 工作台 · 请登录授权账号继续</p>
        </div>
        <SignIn routing="hash" />
      </div>
    );
  }

  if (status === 'checking') {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-surface-soft px-4 text-center">
        <AgentRoomLogo markClassName="h-9 w-9" wordmarkClassName="text-lg" />
        <p className="mt-4 text-sm text-ink-soft">正在验证登录会话与访问权限…</p>
      </div>
    );
  }

  if (status === 'forbidden') {
    const email = user?.primaryEmailAddress?.emailAddress ?? '';
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-surface-soft px-4">
        <div className="w-full max-w-md rounded-xl border border-border bg-surface p-8 text-center shadow-card">
          <div className="mb-4 flex justify-center">
            <AgentRoomLogo markClassName="h-8 w-8" wordmarkClassName="text-base" />
          </div>
          <h1 className="text-lg font-semibold text-ink">暂无访问权限</h1>
          <p className="mt-2 text-sm text-ink-soft">
            {email ? `当前账号（${email}）不在本私有会议室的允许名单内。` : errorMessage}
          </p>
          <p className="mt-2 text-xs text-ink-faint">
            请联系管理员将该邮箱添加到 Vercel 环境变量 <code className="rounded bg-surface-softer px-1">ALLOWED_EMAILS</code>。
          </p>
          <button
            type="button"
            onClick={() => void signOut()}
            className="mt-6 inline-flex h-10 w-full items-center justify-center rounded-lg bg-strong px-4 text-sm font-semibold text-white transition hover:bg-strong-2"
          >
            退出并切换账号
          </button>
        </div>
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-surface-soft px-4">
        <div className="w-full max-w-md rounded-xl border border-red-200 bg-surface p-8 text-center shadow-card">
          <h1 className="text-lg font-semibold text-red-700">认证服务暂不可用</h1>
          <p className="mt-2 text-xs text-ink-soft break-words">{errorMessage}</p>
          <div className="mt-6 flex gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="flex-1 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-white"
            >
              重试
            </button>
            <button
              type="button"
              onClick={() => void signOut()}
              className="flex-1 rounded-lg border border-border bg-surface px-4 py-2 text-sm font-semibold text-ink"
            >
              退出登录
            </button>
          </div>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}

/**
 * 全站 Clerk 登录门禁：未配置 Key 时 fail-closed 拦截，未登录强制跳转登录页
 */
export function AuthGate({ children }: AuthGateProps) {
  if (!ENV.clerkPublishableKey) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-surface-soft px-4">
        <div className="w-full max-w-md rounded-xl border border-amber-200 bg-surface p-8 text-center shadow-card">
          <div className="mb-4 flex justify-center">
            <AgentRoomLogo markClassName="h-8 w-8" wordmarkClassName="text-base" />
          </div>
          <h1 className="text-lg font-semibold text-ink">尚未完成认证配置</h1>
          <p className="mt-2 text-sm text-ink-soft">
            本站点已启用私有登录保护，但未检测到 <code className="rounded bg-surface-softer px-1">VITE_CLERK_PUBLISHABLE_KEY</code>。
          </p>
          <p className="mt-2 text-xs text-ink-faint">
            请在 Vercel 环境变量中配置 Clerk 公钥、私钥与白名单后重新部署。
          </p>
        </div>
      </div>
    );
  }

  return (
    <ClerkProvider publishableKey={ENV.clerkPublishableKey} afterSignOutUrl="/">
      <VerifiedSessionGate>{children}</VerifiedSessionGate>
    </ClerkProvider>
  );
}
