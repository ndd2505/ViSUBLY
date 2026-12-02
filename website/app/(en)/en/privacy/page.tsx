import LegalPage from '@/components/LegalPage';
import { pageMeta } from '@/lib/meta';

export const metadata = pageMeta('en', 'privacy');

export default function Page() {
  return <LegalPage lang="en" doc="privacy" />;
}
