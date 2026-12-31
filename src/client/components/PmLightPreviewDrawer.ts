import type { DeliverablePreviewResponse, PmDeliverableItem } from '../../contracts/office-panel.schema.js';
import type { DeliverableOpenApiResponse } from '../api.js';
import { renderIcon } from '../icons.js';
import type { ReactElementLike, ReactRuntime } from '../types.js';

export interface PmLightPreviewDrawerProps {
  readonly leaderId: string;
  readonly item: PmDeliverableItem;
  readonly onLoadPreview: (pmId: string, deliverableId: string) => Promise<DeliverablePreviewResponse>;
  readonly onOpenExternal: (
    pmId: string,
    deliverableId: string,
    action?: 'open' | 'reveal'
  ) => Promise<DeliverableOpenApiResponse>;
  readonly onOpenNativeSidebar?: (item: PmDeliverableItem) => void;
  readonly onClose: () => void;
}

function formatSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function createPmLightPreviewDrawer(React: ReactRuntime) {
  const h = React.createElement;

  return function PmLightPreviewDrawer(props: PmLightPreviewDrawerProps): ReactElementLike {
    const [loading, setLoading] = React.useState<boolean>(true);
    const [result, setResult] = React.useState<DeliverablePreviewResponse | null>(null);
    const [copied, setCopied] = React.useState<boolean>(false);
    const [opening, setOpening] = React.useState<boolean>(false);

    React.useEffect(() => {
      let cancelled = false;
      setLoading(true);
      setResult(null);
      setCopied(false);
      void props
        .onLoadPreview(props.leaderId, props.item.id)
        .then((res) => {
          if (!cancelled) {
            setResult(res);
            setLoading(false);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setResult({
              ok: false,
              code: 'PREVIEW_FAILED',
              error: err instanceof Error ? err.message : String(err)
            });
            setLoading(false);
          }
        });
      return () => {
        cancelled = true;
      };
    }, [props.leaderId, props.item.id]);

    React.useEffect(() => {
      if (typeof window === 'undefined') return;
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          props.onClose();
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [props.onClose]);

    const handleCopyPath = () => {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(props.item.filePath);
          setCopied(true);
          setTimeout(() => setCopied(false), 1800);
        }
      } catch {
        // ignore clipboard error
      }
    };

    const handleOpenOs = () => {
      if (opening) return;
      setOpening(true);
      void props
        .onOpenExternal(props.leaderId, props.item.id, 'open')
        .finally(() => setOpening(false));
    };

    const renderBody = (): ReactElementLike => {
      if (loading) {
        return h(
          'div',
          { className: 'pm-studio-preview-state', 'data-pm-preview-state': 'loading' },
          '正在加载工作室内置轻预览…'
        );
      }
      if (!result || !result.ok) {
        return h(
          'div',
          { className: 'pm-studio-preview-state is-error', 'data-pm-preview-state': 'error' },
          renderIcon(React, 'alert', 16, '#f87171'),
          h('div', { className: 'pm-studio-preview-msg' }, result?.error ?? '预览加载失败'),
          h(
            'div',
            { className: 'pm-studio-preview-fallback-actions' },
            h(
              'button',
              { type: 'button', className: 'pm-studio-btn sm primary', onClick: handleOpenOs },
              '系统默认打开'
            ),
            h(
              'button',
              { type: 'button', className: 'pm-studio-btn sm', onClick: handleCopyPath },
              copied ? '已复制路径' : '复制路径'
            )
          )
        );
      }
      if (result.contentKind === 'html' && typeof result.content === 'string') {
        return h('iframe', {
          className: 'pm-studio-preview-iframe',
          title: `预览 ${props.item.fileName}`,
          sandbox: 'allow-scripts',
          srcDoc: result.content,
          'data-pm-preview-kind': 'html'
        });
      }
      if (result.contentKind === 'image' && typeof result.content === 'string') {
        return h(
          'div',
          { className: 'pm-studio-preview-image-wrap', 'data-pm-preview-kind': 'image' },
          h('img', {
            className: 'pm-studio-preview-image',
            src: result.content,
            alt: props.item.fileName
          })
        );
      }
      if (result.contentKind === 'text' && typeof result.content === 'string') {
        return h(
          'div',
          { className: 'pm-studio-preview-text-wrap', 'data-pm-preview-kind': 'text' },
          result.truncated
            ? h(
                'div',
                { className: 'pm-studio-preview-trunc-note' },
                '文件超过 512 KB，当前展示前段预览；点击「系统默认打开」查看完整内容。'
              )
            : null,
          h('pre', { className: 'pm-studio-preview-pre' }, result.content)
        );
      }
      return h(
        'div',
        { className: 'pm-studio-preview-state', 'data-pm-preview-state': 'unsupported' },
        renderIcon(React, 'file', 18, 'currentColor'),
        h(
          'div',
          { className: 'pm-studio-preview-msg' },
          result.error ?? `当前格式（${props.item.extension || props.item.category}）暂不支持工作室内轻预览`
        ),
        h(
          'div',
          { className: 'pm-studio-preview-fallback-actions' },
          h(
            'button',
            { type: 'button', className: 'pm-studio-btn sm primary', onClick: handleOpenOs },
            opening ? '打开中…' : '系统默认打开'
          ),
          props.onOpenNativeSidebar
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-btn sm',
                  onClick: () => props.onOpenNativeSidebar?.(props.item)
                },
                '在原生侧栏打开'
              )
            : null
        )
      );
    };

    return h(
      'div',
      {
        className: 'pm-studio-preview-drawer',
        role: 'dialog',
        'aria-label': `内置轻预览 ${props.item.fileName}`,
        'data-pm-light-preview': 'true'
      },
      h(
        'div',
        { className: 'pm-studio-preview-head' },
        h(
          'div',
          { className: 'pm-studio-preview-title-group' },
          renderIcon(React, 'eye', 13, 'var(--dsw-alias-state-business-primary, #4e8ef7)'),
          h('span', { className: 'pm-studio-preview-name', title: props.item.filePath }, props.item.fileName),
          h(
            'span',
            { className: 'pm-studio-preview-meta' },
            [props.item.displayPath, formatSize(result?.sizeBytes ?? props.item.sizeBytes)]
              .filter(Boolean)
              .join(' · ')
          )
        ),
        h(
          'div',
          { className: 'pm-studio-preview-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'pm-studio-btn sm',
              title: '使用系统默认应用打开',
              disabled: opening,
              onClick: handleOpenOs
            },
            renderIcon(React, 'external', 11, 'currentColor'),
            opening ? '打开中…' : '默认打开'
          ),
          props.onOpenNativeSidebar
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'pm-studio-btn sm',
                  title: '跳转并在 DSH 原生右侧栏打开',
                  onClick: () => props.onOpenNativeSidebar?.(props.item)
                },
                renderIcon(React, 'panelRight', 11, 'currentColor'),
                '原生侧栏'
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'pm-studio-dlv-act-btn',
              title: '复制路径',
              'aria-label': '复制路径',
              onClick: handleCopyPath
            },
            renderIcon(React, copied ? 'check' : 'copy', 12, 'currentColor')
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'pm-studio-dlv-act-btn',
              title: '关闭预览 (Esc)',
              'aria-label': '关闭轻预览',
              'data-pm-light-preview-close': 'true',
              onClick: props.onClose
            },
            renderIcon(React, 'close', 12, 'currentColor')
          )
        )
      ),
      h('div', { className: 'pm-studio-preview-body' }, renderBody())
    );
  };
}
