import { Preferences } from './pages/Preferences';
import { Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, RequireAuth, RequireOwner } from './auth/auth';
import Layout from './components/Layout';
import { Setup, Login } from './pages/AuthPages';
import Chat from './pages/Chat';
import Partners from './pages/Partners';
import {
  Companion,
  Memories,
  Goals,
  Interests,
  Relationship,
} from './pages/Cognition';
import Proposals from './pages/Proposals';
import { Consents, Actions } from './pages/Governance';
import { Privacy, Audit, Ops } from './pages/System';
import Settings, { SettingsMedia } from './pages/Settings';
import { SharedExperiences, MemoryAlbum } from './pages/SharedMemories';
import Plugins from './pages/Plugins';
import KnowledgeBase from './pages/KnowledgeBase';
import Channels from './pages/Channels';
import Growth from './pages/Growth';
import GrowthMoments from './pages/GrowthMoments';
import NetworkSettings from './pages/NetworkSettings';
import SystemHub from './pages/SystemHub';

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuth>
      <Layout>{children}</Layout>
    </RequireAuth>
  );
}

/** 仅所有者可用的管理/配置页面：路由层拦截，普通成员即使直接输入 URL 也只看到无权限说明。 */
function OwnerShell({ children }: { children: React.ReactNode }) {
  return (
    <Shell>
      <RequireOwner>{children}</RequireOwner>
    </Shell>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <Routes>
        <Route path="/setup" element={<Setup />} />
        <Route path="/preferences" element={<Shell><Preferences/></Shell>} />
        <Route path="/login" element={<Login />} />

        <Route
          path="/partners"
          element={
            <OwnerShell>
              <Partners />
            </OwnerShell>
          }
        />
        <Route
          path="/chat/:id?"
          element={
            <Shell>
              <Chat />
            </Shell>
          }
        />
        <Route
          path="/growth/diary"
          element={
            <Shell>
              <Growth initialView="diary" />
            </Shell>
          }
        />
        <Route
          path="/growth/moments"
          element={
            <Shell>
              <GrowthMoments />
            </Shell>
          }
        />
        <Route
          path="/memories/experiences"
          element={
            <Shell>
              <SharedExperiences />
            </Shell>
          }
        />
        <Route
          path="/memories/album"
          element={
            <Shell>
              <MemoryAlbum />
            </Shell>
          }
        />
        <Route
          path="/settings/media"
          element={
            <OwnerShell>
              <SettingsMedia />
            </OwnerShell>
          }
        />
        <Route
          path="/settings/network"
          element={
            <OwnerShell>
              <NetworkSettings />
            </OwnerShell>
          }
        />
        <Route
          path="/companion"
          element={
            <Shell>
              <Companion />
            </Shell>
          }
        />
        <Route
          path="/memories"
          element={
            <Shell>
              <Memories />
            </Shell>
          }
        />
        <Route
          path="/goals"
          element={
            <Shell>
              <Goals />
            </Shell>
          }
        />
        <Route
          path="/interests"
          element={
            <Shell>
              <Interests />
            </Shell>
          }
        />
        <Route
          path="/relationship"
          element={
            <Shell>
              <Relationship />
            </Shell>
          }
        />
        <Route
          path="/proposals"
          element={
            <Shell>
              <Proposals />
            </Shell>
          }
        />
        <Route
          path="/todos"
          element={
            <Shell>
              <Proposals />
            </Shell>
          }
        />
        <Route
          path="/consents"
          element={
            <Shell>
              <Consents />
            </Shell>
          }
        />
        <Route
          path="/actions"
          element={
            <Shell>
              <Actions />
            </Shell>
          }
        />
        <Route
          path="/privacy"
          element={
            <Shell>
              <Privacy />
            </Shell>
          }
        />
        <Route
          path="/audit"
          element={
            <OwnerShell>
              <Audit />
            </OwnerShell>
          }
        />
        <Route
          path="/ops"
          element={
            <OwnerShell>
              <Ops />
            </OwnerShell>
          }
        />
        <Route
          path="/settings"
          element={
            <OwnerShell>
              <Settings />
            </OwnerShell>
          }
        />
        <Route
          path="/capabilities"
          element={
            <OwnerShell>
              <Settings />
            </OwnerShell>
          }
        />
        <Route
          path="/growth"
          element={
            <Shell>
              <Growth />
            </Shell>
          }
        />
        <Route
          path="/system"
          element={
            <Shell>
              <SystemHub />
            </Shell>
          }
        />

        <Route
          path="/knowledge"
          element={
            <Shell>
              <KnowledgeBase />
            </Shell>
          }
        />
        <Route
          path="/plugins"
          element={
            <OwnerShell>
              <Plugins />
            </OwnerShell>
          }
        />
        <Route
          path="/channels"
          element={
            <OwnerShell>
              <Channels />
            </OwnerShell>
          }
        />
        <Route path="/" element={<Navigate to="/chat" replace />} />
        <Route path="*" element={<Navigate to="/chat" replace />} />
      </Routes>
    </AuthProvider>
  );
}