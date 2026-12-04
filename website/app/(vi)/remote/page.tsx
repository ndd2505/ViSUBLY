import RemotePage from '@/components/RemotePage';
import { pageMeta } from '@/lib/meta';

export const metadata = pageMeta('vi', 'remote');

export default function Page() {
  return <RemotePage lang="vi" />;
}
