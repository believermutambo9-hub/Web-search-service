import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import { auth, googleAuthProvider } from '../lib/firebase.ts';

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  authError: string | null;
  googleAccessToken: string | null;
  signInWithGoogle: () => Promise<void>;
  connectGoogleWorkspace: () => Promise<string | null>;
  clearGoogleAccessToken: () => void;
  logout: () => Promise<void>;
  getIdToken: () => Promise<string | null>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  // Strictly in-memory OAuth access token (never persisted in localStorage/sessionStorage)
  const [googleAccessToken, setGoogleAccessToken] = useState<string | null>(null);
  const isSigningInRef = useRef(false);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      if (!nextUser) {
        setGoogleAccessToken(null);
      } else if (!isSigningInRef.current) {
        // On full page reload Firebase restores user session without OAuth access token
        setGoogleAccessToken((prev) => prev);
      }
      setLoading(false);
    });
    return () => unsubscribe();
  }, []);

  const performGooglePopup = useCallback(async (forceConsent = false): Promise<string | null> => {
    setAuthError(null);
    isSigningInRef.current = true;
    try {
      googleAuthProvider.setCustomParameters(
        forceConsent ? { prompt: 'consent select_account' } : { prompt: 'select_account' },
      );
      const result = await signInWithPopup(auth, googleAuthProvider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      const token = credential?.accessToken || null;
      setGoogleAccessToken(token);
      setUser(result.user);
      return token;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to sign in with Google.';
      setAuthError(msg);
      throw err;
    } finally {
      isSigningInRef.current = false;
    }
  }, []);

  const signInWithGoogle = useCallback(async () => {
    try {
      await performGooglePopup(false);
    } catch {
      // authError is already set for UI display
    }
  }, [performGooglePopup]);

  const connectGoogleWorkspace = useCallback(async (): Promise<string | null> => {
    return performGooglePopup(true);
  }, [performGooglePopup]);

  const clearGoogleAccessToken = useCallback(() => {
    setGoogleAccessToken(null);
  }, []);

  const logout = useCallback(async () => {
    setAuthError(null);
    try {
      await signOut(auth);
      setGoogleAccessToken(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to sign out.';
      setAuthError(msg);
    }
  }, []);

  const getIdToken = useCallback(async () => {
    if (!auth.currentUser) return null;
    return auth.currentUser.getIdToken();
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        authError,
        googleAccessToken,
        signInWithGoogle,
        connectGoogleWorkspace,
        clearGoogleAccessToken,
        logout,
        getIdToken,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside an AuthProvider');
  }
  return ctx;
}
