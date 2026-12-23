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
      p.set('types', 'proactive,relationship,contact_control,memory,action');
      p.set('limit', '40');
      if (pageParam) p.set('cursor', pageParam);
      return api.get<{ items: TimelineItem[]; nextCursor?: string | null }>(`/growth/timeline?${p.toString()}`);
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });

  const items = (query.data?.pages.flatMap((page) => page.items ?? []) ?? []).slice().sort((a, b) => {
    const tb = Date.parse(b.occurredAt);
    const ta = Date.parse(a.occurredAt);
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="共同回忆"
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
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-800">
          共同经历读取失败：{query.error instanceof Error ? query.error.message : '请稍后再试'}
        </div>
      ) : items.length === 0 ? (
        <Card>
          <Empty text="还没有共同经历记录" />
        </Card>
      ) : (
        <div className="space-y-4">
          <ol className="space-y-4">
            {items.map((item, index) => {
              const label = dayLabel(item.occurredAt);
              const prevLabel = index > 0 ? dayLabel(items[index - 1]!.occurredAt) : '';
              return (
                <li key={item.id}>
                  {label !== prevLabel && (
                    <h2 className="mb-1.5 text-sm font-semibold text-slate-700">{label}</h2>
                  )}
                  <div className="flex min-w-0 items-start gap-3 border-b border-slate-100 py-2 text-sm">
                    <Badge tone="blue">{EXPERIENCE_KIND_LABEL[item.kind] ?? '共同记录'}</Badge>
                    <div className="min-w-0 flex-1">
                      <div className="break-words font-medium text-slate-800">{stripMessageProvenance(item.title ?? '')}</div>
                      {item.summary && <p className="mt-0.5 break-words text-xs leading-5 text-slate-600">{item.summary}</p>}
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                        <time dateTime={item.occurredAt}>{formatDate(item.occurredAt)}</time>
                        {item.refs && item.refs.length > 0 && (
                          <details>
                            <summary className="cursor-pointer">查看记录详情</summary>
                            <div className="mt-1 break-words rounded bg-slate-50 px-2 py-1">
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
            <div className="flex justify-center">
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
    <div className="space-y-4">
      <PageHeader
        eyebrow="共同回忆"
        title="相册"
        description="这里保存着你们在对话和记录中留下的照片与图片。"
      />
      {query.isLoading ? (
        <Spinner text="正在打开相册…" />
      ) : query.isError ? (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-800">
          相册读取失败：{query.error instanceof Error ? query.error.message : '请稍后再试'}
        </div>
      ) : images.length === 0 ? (
        <Card>
          <Empty text="相册里还没有照片" />
        </Card>
      ) : (
        <div className="feature-grid">
          {images.map((item) => (
            <a
              key={item.mediaId}
              href={`/api/media/${item.mediaId}`}
              target="_blank"
              rel="noreferrer"
              className="feature-card overflow-hidden p-0"
            >
              <img
                src={`/api/media/${item.mediaId}`}
                alt={captureLabel(item.captureSource ?? 'file', item.capturePurpose ?? 'chat')}
                loading="lazy"
                className="h-44 w-full object-cover"
              />
              <span className="block px-3 py-2">
                <span className="feature-card-title text-sm">
                  {captureLabel(item.captureSource ?? 'file', item.capturePurpose ?? 'chat')}
                </span>
                <span className="feature-card-desc block text-xs">{formatDate(item.createdAt)}</span>
              </span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
