import { DICT, type Lang } from '@/content/dict';
import Footer from './Footer';
import Header from './Header';
import Icons from './Icons';
import RemoteClient from './RemoteClient';
import '../app/remote.css';

// /remote/ and /en/remote/: the pinned iPhone entry point. Everything interactive is in RemoteClient.
export default function RemotePage({ lang }: { lang: Lang }) {
  const t = DICT[lang].remote;
  return (
    <>
      <Icons />
      <div className="page legal remote">
        <Header lang={lang} page="remote" solid />
        <main className="wrap">
          <div className="rm-wrap">
            <h1>{t.h1}</h1>
            <p className="rm-lead">{t.lead}</p>
            <p className="rm-priv"><svg className="i" aria-hidden="true"><use href="#i-shield" /></svg>{t.privacy}</p>
            <RemoteClient t={t} lang={lang} />
          </div>
        </main>
        <div className="solid"><Footer lang={lang} /></div>
      </div>
    </>
  );
}
