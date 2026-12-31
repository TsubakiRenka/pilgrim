import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';
import { Badge, Button, Card, Empty, PageHeader, Spinner, formatDate } from '../components/ui';
import { captureLabel } from '../lib/media-capture';
import { stripMessageProvenance } from '../lib/message-presentation';

interface TimelineItem {
  id: string;
  kind: string;
  phase: string;
  title: string;
  summary?: string;
  occurredAt: string;
  refs?: { type: string; id: string }[];
}

const EXPERIENCE_KIND_LABEL: Record<string, string> = {
  proactive: '主动关心',
  relationship: '关系变化',
  contact_control: '联系约定',
  memory: '共同记忆',
  action: '一起完成',
};

function dayLabel(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' });
  } catch {
    return iso;
  }
}

export function SharedExperiences() {
  const { me } = useAuth();
  const isOwner = me?.user.role === 'owner';
  const query = useInfiniteQuery({
    queryKey: ['shared-experiences'],
    enabled: isOwner,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams();
      p.set('types', 'proactive,relationship,memory,action');
      p.set('limit', '40');
      if (pageParam) p.set('cursor', pageParam);
      return api.get<{ items: TimelineItem[]; nextCursor?: string | null }>(`/growth/timeline?${p.toString()}`);
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });

  // E-21：共同经历只展示确有双方参与且已完成的有效事件，过滤内部控制事件、失败/跳过尝试以及单方独立事实记忆。
  const items = (query.data?.pages.flatMap((page) => page.items ?? []) ?? [])
    .filter((item) => {
      if (['failed', 'skipped', 'candidate', 'proposed'].includes(item.phase)) return false;
      if (item.kind === 'contact_control') return false;
      if (item.kind === 'memory') {
        const text = `${item.title ?? ''} ${item.summary ?? ''}`;
        return /(一起|共同|我们|双方|约定|共享|陪伴|选片|聊天|对话)/.test(text);
      }
      return true;
    })
    .slice()
    .sort((a, b) => {
      const tb = Date.parse(b.occurredAt);
      const ta = Date.parse(a.occurredAt);
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    });

  return (
    <div className="stack">
      <PageHeader
        eyebrow="她的世界"
        title="共同经历"
        description="按事情真正发生的时间，回看你们一起经历过的重要时刻。"
      />
      {!isOwner ? (
        <Card>
          <Empty text="共同经历记录仅所有者可查看" />
        </Card>
      ) : query.isLoading ? (
        <Spinner text="正在整理共同经历…" />
      ) : query.isError ? (
        <div role="alert" className="notice red">
          共同经历读取失败：{query.error instanceof Error ? query.error.message : '请稍后再试'}
        </div>
      ) : items.length === 0 ? (
        <Card>
          <Empty text="还没有共同经历记录" />
        </Card>
      ) : (
        <div className="stack">
          <ol className="stack">
            {items.map((item, index) => {
              const label = dayLabel(item.occurredAt);
              const prevLabel = index > 0 ? dayLabel(items[index - 1]!.occurredAt) : '';
              return (
                <li key={item.id}>
                  {label !== prevLabel && (
                    <h2 className="subtitle mb-1">{label}</h2>
                  )}
                  <div className="timeline-row">
                    <Badge tone="blue">{EXPERIENCE_KIND_LABEL[item.kind] ?? '共同记录'}</Badge>
                    <div className="row-main">
                      <div className="strong">{stripMessageProvenance(item.title ?? '')}</div>
                      {item.summary && <p className="muted-xs">{item.summary}</p>}
                      <div className="toolbar-row muted-xs mt-1">
                        <time dateTime={item.occurredAt}>{formatDate(item.occurredAt)}</time>
                        {item.refs && item.refs.length > 0 && (
                          <details>
                            <summary className="cursor-pointer">查看记录详情</summary>
                            <div className="sub-card mt-1">
                              {item.refs.slice(0, 3).map((r) => `${r.type} · ${r.id.slice(0, 8)}…`).join('、')}
                            </div>
                          </details>
                        )}
                      </div>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
          {query.hasNextPage && (
            <div className="center-row">
              <Button variant="secondary" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                加载更多
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface MediaItem {
  mediaId: string;
  kind: string;
  mimeType: string;
  captureSource?: string;
  capturePurpose?: string;
  createdAt: string;
}

export function MemoryAlbum() {
  const query = useQuery({
    queryKey: ['memory-album'],
    queryFn: () => api.get<{ items: MediaItem[] }>('/media'),
  });
  const images = (query.data?.items ?? []).filter(
    (item) => item.kind === 'image' || String(item.mimeType ?? '').startsWith('image/'),
  );

  return (
    <div className="stack">
      <PageHeader
        eyebrow="她的世界"
        title="相册"
        description="这里保存着你们在对话和记录中留下的照片与图片。"
      />
      {query.isLoading ? (
        <Spinner text="正在打开相册…" />
      ) : query.isError ? (
        <div role="alert" className="notice red">
          相册读取失败：{query.error instanceof Error ? query.error.message : '请稍后再试'}
        </div>
      ) : images.length === 0 ? (
        <Card>
          <Empty text="相册里还没有照片" />
        </Card>
      ) : (
        <div className="card-grid album-grid">
          {images.map((item) => (
            <a
              key={item.mediaId}
              href={`/api/media/${item.mediaId}`}
              target="_blank"
              rel="noreferrer"
              className="album-card"
            >
              <img
                src={`/api/media/${item.mediaId}`}
                alt={captureLabel(item.captureSource ?? 'file', item.capturePurpose ?? 'chat')}
                loading="lazy"
                className="album-thumb"
              />
              <span className="caption">
                <span className="subtitle">
                  {captureLabel(item.captureSource ?? 'file', item.capturePurpose ?? 'chat')}
                </span>
                <span className="muted-xs block">{formatDate(item.createdAt)}</span>
              </span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
