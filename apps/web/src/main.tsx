import React from 'react';
import ReactDOM from 'react-dom/client';
import { RouterProvider } from 'react-router-dom';
import { router } from './router.js';
import { AuthGate } from './components/AuthGate.js';
import './index.css';

// NOTE: 私有部署模式下由 AuthGate 强制执行 Clerk 登录与服务端白名单校验
const root = ReactDOM.createRoot(document.getElementById('root')!);

root.render(
  <React.StrictMode>
    <AuthGate>
      <RouterProvider router={router} />
    </AuthGate>
  </React.StrictMode>,
);
