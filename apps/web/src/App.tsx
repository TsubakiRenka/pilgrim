import { Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, RequireAuth } from './auth/auth';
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
import { Privacy, Audit, Ops, Settings } from './pages/System';
import Plugins from './pages/Plugins';
import KnowledgeBase from './pages/KnowledgeBase';
import Channels from './pages/Channels';
import Growth from './pages/Growth';
import SystemHub from './pages/SystemHub';

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuth>
      <Layout>{children}</Layout>
    </RequireAuth>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <Routes>
        <Route path="/setup" element={<Setup />} />
        <Route path="/login" element={<Login />} />

        <Route
          path="/partners"
          element={
            <Shell>
              <Partners />
            </Shell>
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
            <Shell>
              <Audit />
            </Shell>
          }
        />
        <Route
          path="/ops"
          element={
            <Shell>
              <Ops />
            </Shell>
          }
        />
        <Route
          path="/settings"
          element={
            <Shell>
              <Settings />
            </Shell>
          }
        />
        <Route
          path="/capabilities"
          element={
            <Shell>
              <Settings />
            </Shell>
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
            <Shell>
              <Plugins />
            </Shell>
          }
        />
        <Route
          path="/channels"
          element={
            <Shell>
              <Channels />
            </Shell>
          }
        />
        <Route path="/" element={<Navigate to="/chat" replace />} />
        <Route path="*" element={<Navigate to="/chat" replace />} />
      </Routes>
    </AuthProvider>
  );
}
