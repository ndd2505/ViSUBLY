import LegalPage from '@/components/LegalPage';
import { pageMeta } from '@/lib/meta';

export const metadata = pageMeta('vi', 'terms');

export default function Page() {
  return <LegalPage lang="vi" doc="terms" />;
}
