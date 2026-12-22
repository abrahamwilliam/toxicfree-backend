import React, {useEffect, useState} from 'react';
import {ActivityIndicator, Button, SafeAreaView, Text, TextInput, View} from 'react-native';
import * as SecureStore from 'expo-secure-store';

const API = 'http://10.0.2.2:3000'; // Android emulator -> host machine. Use your LAN IP on a physical phone.

// Product categorisation API helper. Use this from your real ToxicFree product screens.
export async function categorizeProduct(product) {
  const response = await fetch(`${API}/products/categorize`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(product),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'CATEGORIZATION_FAILED');
  return data;
}
let accessToken = null;

async function authRequest(path, body) {
  const response = await fetch(`${API}${path}`, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'REQUEST_FAILED');
  return data;
}

async function saveSession(data) {
  accessToken = data.accessToken;
  await SecureStore.setItemAsync('toxicfree_refresh_token', data.refreshToken);
}

async function refreshSession() {
  const refreshToken = await SecureStore.getItemAsync('toxicfree_refresh_token');
  if (!refreshToken) return null;
  try {
    const data = await authRequest('/auth/refresh', {refreshToken});
    await saveSession(data);
    return data.user;
  } catch {
    accessToken = null;
    await SecureStore.deleteItemAsync('toxicfree_refresh_token');
    return null;
  }
}

export default function App() {
  const [screen, setScreen] = useState('loading');
  const [mode, setMode] = useState('login');
  const [email, setEmail] = useState('');
  const [firstName, setFirstName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [user, setUser] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => { refreshSession().then(u => { setUser(u); setScreen(u ? 'home' : 'auth'); }); }, []);

  async function submit() {
    setError('');
    try {
      const body = mode === 'login'
        ? { email, password }
        : { email, firstName, password, confirmPassword };
      const data = await authRequest(mode === 'login' ? '/auth/login' : '/auth/signup', body);
      await saveSession(data);
      setUser(data.user);
      setScreen('home');
    } catch (e) { setError(e.message); }
  }

  async function logout() {
    const refreshToken = await SecureStore.getItemAsync('toxicfree_refresh_token');
    if (refreshToken) await authRequest('/auth/logout', {refreshToken}).catch(() => {});
    accessToken = null;
    await SecureStore.deleteItemAsync('toxicfree_refresh_token');
    setUser(null); setScreen('auth');
  }

  if (screen === 'loading') return <SafeAreaView><ActivityIndicator size="large" /></SafeAreaView>;
  if (screen === 'auth') return (
    <SafeAreaView style={{padding:24,gap:12}}>
      <Text style={{fontSize:30,fontWeight:'700'}}>ToxicFree</Text>
      <Text>{mode === 'login' ? 'Sign in' : 'Create account'}</Text>
      <TextInput placeholder="Email" autoCapitalize="none" keyboardType="email-address" value={email} onChangeText={setEmail} style={{borderWidth:1,padding:12}} />
      {mode === 'signup' && (
        <TextInput placeholder="First name" autoCapitalize="words" value={firstName} onChangeText={setFirstName} style={{borderWidth:1,padding:12}} />
      )}
      <TextInput placeholder="New password (8+ characters)" secureTextEntry value={password} onChangeText={setPassword} style={{borderWidth:1,padding:12}} />
      {mode === 'signup' && (
        <TextInput placeholder="Confirm password" secureTextEntry value={confirmPassword} onChangeText={setConfirmPassword} style={{borderWidth:1,padding:12}} />
      )}
      {!!error && <Text style={{color:'red'}}>{error}</Text>}
      <Button title={mode === 'login' ? 'Login' : 'Sign up'} onPress={submit} />
      <Button title={mode === 'login' ? 'Create account' : 'Already have an account? Login'} onPress={() => setMode(mode === 'login' ? 'signup' : 'login')} />
    </SafeAreaView>
  );
  return <SafeAreaView style={{padding:24,gap:16}}><Text style={{fontSize:26,fontWeight:'700'}}>Welcome</Text><Text>{user?.firstName ? `Hi, ${user.firstName}` : 'Welcome'}</Text>
  <Text>{user?.email}</Text><Button title="Logout" onPress={logout} /></SafeAreaView>;
}
