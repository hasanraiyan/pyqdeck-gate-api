import { useEffect, useState } from 'react';
import { Home } from './components/Home';
import { NewPaper } from './components/NewPaper';
import { WorkspaceView } from './components/WorkspaceView';

type Route = { name: 'home' } | { name: 'new' } | { name: 'workspace'; id: string };

function parseHash(): Route {
  const parts = window.location.hash.replace(/^#/, '').split('/').filter(Boolean);
  if (parts[0] === 'new') return { name: 'new' };
  if (parts[0] === 'w' && parts[1]) return { name: 'workspace', id: parts[1] };
  return { name: 'home' };
}

export function navigate(path: string): void {
  window.location.hash = path;
}

export default function App() {
  const [route, setRoute] = useState<Route>(parseHash);

  useEffect(() => {
    const onChange = () => setRoute(parseHash());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);

  if (route.name === 'new') return <NewPaper />;
  if (route.name === 'workspace') return <WorkspaceView key={route.id} id={route.id} />;
  return <Home />;
}
