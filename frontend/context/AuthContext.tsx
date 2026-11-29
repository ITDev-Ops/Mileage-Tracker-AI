import React, { createContext, useContext, useState, useEffect } from 'react';
import { Platform, Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as WebBrowser from 'expo-web-browser';
import * as AuthSession from 'expo-auth-session';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { API } from '../services/api';

// Complete any pending web-based auth sessions
WebBrowser.maybeCompleteAuthSession();

export interface User {
  user_id: string;
  email: string;
  name: string;
  picture?: string;
  subscription_tier: string;
  occupation_type: string;
  tax_country: string;
  vehicle_type?: string;
  invited_team_plan?: string;
  legal_consent_required?: boolean;
  missing_consents?: string[];
  current_legal_versions?: Record<string, string>;
  legal_agreements?: Record<string, any>;
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  loading: boolean;
  login: (email?: string, password?: string) => Promise<void>;
  register: (name?: string, email?: string, password?: string, token?: string, legalConsent?: Record<string, any>) => Promise<void>;
  acceptLegalTerms: (consentData: { tos_agreed: boolean; privacy_policy_agreed: boolean; product_video_agreed: boolean }) => Promise<void>;
  loginWithGoogle: () => Promise<User | null>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({} as AuthContextType);

const authLog = (message: string, data?: any) => {
  const prefix = `[Auth][${Platform.OS}]`;
  if (data !== undefined) {
    console.log(prefix, message, typeof data === 'object' ? JSON.stringify(data) : data);
  } else {
    console.log(prefix, message);
  }
};

const TOKEN_KEY = '@multimile_jwt_token';

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  // We should set loading to true initially for all platforms to await stored session checks
  const [loading, setLoading] = useState(true);

  // Load token on startup
  useEffect(() => {
    loadStoredSession();
  }, []);

  // Synchronize tax_country and subscription_tier to AsyncStorage for non-React utility modules
  useEffect(() => {
    const syncUserMetadata = async () => {
      if (user) {
        try {
          await AsyncStorage.setItem('tax_country', user.tax_country || 'US');
          await AsyncStorage.setItem('subscription_tier', user.subscription_tier || 'free');
        } catch (e) {
          console.log('[AuthContext] Failed to save user metadata to AsyncStorage:', e);
        }
      } else {
        try {
          await AsyncStorage.removeItem('tax_country');
          await AsyncStorage.removeItem('subscription_tier');
        } catch {}
      }
    };
    syncUserMetadata();
  }, [user]);

  const loadStoredSession = async () => {
    try {
      const storedToken = await AsyncStorage.getItem(TOKEN_KEY);
      const storedUser = await AsyncStorage.getItem('@multimile_user');
      
      if (storedToken) {
        authLog('loadStoredSession: Found token.');
        setToken(storedToken);
        
        if (storedUser) {
          try {
            const parsedUser = JSON.parse(storedUser);
            setUser(parsedUser);
            authLog('loadStoredSession: Stored user set from cache.', parsedUser.email);
          } catch (parseErr) {
            authLog('loadStoredSession: Failed to parse stored user:', parseErr);
          }
        }
        
        // Try validating with the backend
        try {
          const userData = await API.getMe(storedToken);
          setUser(userData);
          await AsyncStorage.setItem('@multimile_user', JSON.stringify(userData));
          authLog('loadStoredSession: User verified and updated from backend successfully.');
        } catch (apiError: any) {
          authLog('loadStoredSession: API verification failed:', apiError.message);
          // Check if it is a network connectivity error
          const isNetworkError = apiError.message.includes('Unable to connect') || 
                                 apiError.message.includes('Network request failed') || 
                                 apiError.message.includes('fetch') ||
                                 apiError.message.includes('Timeout');
                                 
          if (isNetworkError) {
            authLog('loadStoredSession: Network issue, keeping cached session.');
          } else {
            authLog('loadStoredSession: Invalid/expired token, cleaning up session.');
            await logout();
          }
        }
      } else {
        authLog('loadStoredSession: No token found.');
      }
    } catch (error: any) {
      authLog('loadStoredSession: ERROR restoring session:', error.message);
      await logout();
    } finally {
      setLoading(false);
    }
  };

  const persistSession = async (jwtToken: string, userData: User) => {
    setToken(jwtToken);
    setUser(userData);
    try {
      await AsyncStorage.setItem(TOKEN_KEY, jwtToken);
      await AsyncStorage.setItem('@multimile_user', JSON.stringify(userData));
    } catch (e) {
      authLog('persistSession: failed to save session data', e);
    }
  };

  const login = async (email?: string, password?: string) => {
    setLoading(true);
    authLog('login: Calling custom backend login API...');
    try {
      if (!email || !password) {
        throw new Error('Email and password required');
      }
      const response = await API.authLogin({ email, password });
      await persistSession(response.access_token, response.user);
      authLog('login: Custom login complete');
    } catch (error: any) {
      authLog('login: ERROR', error.message);
      throw error;
    } finally {
      setLoading(false);
    }
  };

  const register = async (name?: string, email?: string, password?: string, token?: string, legalConsent?: Record<string, any>) => {
    setLoading(true);
    authLog('register: Calling custom backend register API...');
    try {
      if (!email || !password || !name) {
        throw new Error('Name, email, and password required');
      }
      const payload = { name, email, password, token, ...(legalConsent || {}) };
      const response = await API.authRegister(payload);
      await persistSession(response.access_token, response.user);
      authLog('register: Custom register complete');
    } catch (error: any) {
      authLog('register: ERROR', error.message);
      throw error;
    } finally {
      setLoading(false);
    }
  };

  const acceptLegalTerms = async (consentData: { tos_agreed: boolean; privacy_policy_agreed: boolean; product_video_agreed: boolean }) => {
    if (!token) throw new Error('Not authenticated');
    try {
      const updatedUser = await API.acceptLegalTerms(token, consentData);
      setUser(updatedUser);
      await AsyncStorage.setItem('@multimile_user', JSON.stringify(updatedUser));
      authLog('acceptLegalTerms: successfully recorded legal agreement.');
    } catch (error: any) {
      authLog('acceptLegalTerms: ERROR', error.message);
      throw error;
    }
  };

  const parseAuthResult = (url: string): Record<string, string> => {
    const params: Record<string, string> = {};
    try {
      const parseSection = (str: string) => {
        if (!str) return;
        str.split('&').forEach((part) => {
          const [k, v] = part.split('=');
          if (k) {
            params[decodeURIComponent(k)] = decodeURIComponent(v || '');
          }
        });
      };

      const queryIdx = url.indexOf('?');
      const hashIdx = url.indexOf('#');

      if (queryIdx !== -1) {
        const queryEnd = hashIdx !== -1 && hashIdx > queryIdx ? hashIdx : undefined;
        parseSection(url.substring(queryIdx + 1, queryEnd));
      }
      if (hashIdx !== -1) {
        parseSection(url.substring(hashIdx + 1));
      }
    } catch (err) {
      console.warn('[GoogleAuth] Error parsing callback URL:', err);
    }
    return params;
  };

  const loginWithGoogle = async (): Promise<User | null> => {
    setLoading(true);
    authLog('loginWithGoogle: Starting Google OAuth flow...');
    try {
      const isExpoGo = Constants.executionEnvironment === ExecutionEnvironment.StoreClient;
      // In Expo Go, use the registered Expo Auth Proxy; in standalone/bare, use native scheme with path
      const redirectUri = isExpoGo
        ? 'https://auth.expo.io/@multisystems/mileage-tracker-ai'
        : AuthSession.makeRedirectUri({
            scheme: 'mileagetracker',
            path: 'auth',
            preferLocalhost: true,
          });
      authLog('loginWithGoogle: redirectUri generated:', redirectUri);
      console.log(`[GoogleAuth] Active Redirect URI: ${redirectUri} (isExpoGo=${isExpoGo})`);
      console.log('[GoogleAuth] Registered in Auth0 Dashboard -> Allowed Callback URLs');

      const auth0Domain = process.env.EXPO_PUBLIC_AUTH0_DOMAIN || 'dev-j470s7j0sap6h6us.us.auth0.com';
      const auth0ClientId = process.env.EXPO_PUBLIC_AUTH0_CLIENT_ID || 'lDGAMwvArDFK38vWl6mH8f1HXSDJlNYb';
      const googleClientId = process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID || process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;

      let authUrl = '';
      if (googleClientId) {
        // Direct Google OAuth 2.0 flow
        const scope = encodeURIComponent('openid email profile');
        authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(googleClientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=token%20id_token&scope=${scope}&nonce=${Date.now()}`;
      } else {
        // Auth0 Google Social Connection flow
        const scope = encodeURIComponent('openid profile email');
        authUrl = `https://${auth0Domain}/authorize?client_id=${encodeURIComponent(auth0ClientId)}&response_type=token%20id_token&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${scope}&connection=google-oauth2&nonce=${Date.now()}`;
      }

      authLog('loginWithGoogle: opening browser auth session with URL:', authUrl);
      const result = await WebBrowser.openAuthSessionAsync(authUrl, redirectUri);
      authLog('loginWithGoogle: browser session result type:', result.type);

      if (result.type === 'success' && result.url) {
        authLog('loginWithGoogle: callback URL received:', result.url);
        const params = parseAuthResult(result.url);

        const idToken = params.id_token;
        const accessToken = params.access_token;
        const code = params.code;

        if (!idToken && !accessToken && !code) {
          throw new Error('Google authentication did not return credentials. Please try again.');
        }

        // Send tokens to backend to verify and authenticate
        authLog('loginWithGoogle: verifying tokens with backend...');
        const response = await API.authGoogle({
          id_token: idToken,
          access_token: accessToken,
          auth_code: code,
        });

        await persistSession(response.access_token, response.user);
        authLog('loginWithGoogle: user successfully authenticated with Google:', response.user?.email);
        return response.user;
      } else if (result.type === 'cancel' || result.type === 'dismiss') {
        authLog('loginWithGoogle: user cancelled or dismissed Google Sign-In');
        return null;
      } else {
        authLog('loginWithGoogle: session unfulfilled:', result.type);
        return null;
      }
    } catch (error: any) {
      authLog('loginWithGoogle: ERROR:', error.message || error);
      Alert.alert(
        'Google Sign-In Error',
        error.message || 'Unable to complete Google sign-in. Please try again or use email/password.'
      );
      throw error;
    } finally {
      setLoading(false);
    }
  };

  const logout = async () => {
    authLog('logout: clearing session and all cached data...');
    setUser(null);
    setToken(null);
    try {
      // Clear token and user cache
      await AsyncStorage.removeItem(TOKEN_KEY);
      await AsyncStorage.removeItem('@multimile_user');
      
      // Clear all user-specific stats & settings
      await AsyncStorage.removeItem('cached_dashboard_stats');
      await AsyncStorage.removeItem('tax_country');
      await AsyncStorage.removeItem('subscription_tier');
      
      // Clear offline tracking & trip data
      await AsyncStorage.removeItem('offline_trips');
      await AsyncStorage.removeItem('offline_api_queue');
      await AsyncStorage.removeItem('last_sync_time');
      await AsyncStorage.removeItem('network_status');
      await AsyncStorage.removeItem('pending_trips');
      await AsyncStorage.removeItem('current_auto_trip');
      await AsyncStorage.removeItem('auto_tracking_enabled');
      await AsyncStorage.removeItem('last_location');
      await AsyncStorage.removeItem('current_active_trip');
      await AsyncStorage.removeItem('auto_driving_detected_time');
      await AsyncStorage.removeItem('auto_last_movement_time');
      await AsyncStorage.removeItem('last_auto_trip_ended_time');
      await AsyncStorage.removeItem('bg_waypoints');
      await AsyncStorage.removeItem('auto_detect_enabled');
      await AsyncStorage.removeItem('force_offline_tracking');
      
      // Clear inspiration caches
      await AsyncStorage.removeItem('selected_category');
      await AsyncStorage.removeItem('custom_message');
      await AsyncStorage.removeItem('ai_message_day');
      await AsyncStorage.removeItem('ai_message_cache');
      await AsyncStorage.removeItem('app_opened_time');
    } catch (e) {
      authLog('logout: error clearing AsyncStorage keys', e);
    }
    authLog('logout: complete');
  };

  const refreshUser = async () => {
    if (!token) return;
    try {
      const userData = await API.getMe(token);
      setUser(userData);
    } catch (error: any) {
      authLog('refreshUser: ERROR', error.message);
      if (error.message.includes('401')) {
         await logout();
      }
    }
  };

  return (
    <AuthContext.Provider value={{ user, token, loading, login, register, acceptLegalTerms, loginWithGoogle, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
