import Home from '@/components/Home';
import { pageMeta } from '@/lib/meta';

export const metadata = pageMeta('vi', 'home');

export default function Page() {
  return <Home lang="vi" />;
}
