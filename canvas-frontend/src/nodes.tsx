import { createContext, useContext, useEffect, useRef } from 'react'
import type { PointerEvent } from 'react'
import {
  BaseBoxShapeUtil, HTMLContainer, T, useEditor, useValue,
  type Editor, type TLArrowBinding, type TLBaseShape, type TLShape, type TLShapeId,
} from 'tldraw'
import { imageUrl } from './api'

export type VideoMode = 'reference' | 'frames'
export type VideoStatus = 'idle' | 'submitting' | 'queued' | 'running' | 'succeeded' | 'failed' | 'paused'

type ImageProps = { w: number; h: number; assetId: string; name: string }
type VideoProps = {
  w: number
  h: number
  prompt: string
  duration: number
  resolution: string
  ratio: string
  status: VideoStatus
  outputUrl: string
  taskId: string
  requestKey: string
  error: string
}

declare module '@tldraw/tlschema' {
  interface TLGlobalShapePropsMap {
    'studio-image': ImageProps
    'studio-video': VideoProps
  }
}

export type ImageShape = TLBaseShape<'studio-image', ImageProps>
export type VideoShape = TLBaseShape<'studio-video', VideoProps>
export type MediaShape = ImageShape | VideoShape

export const IMAGE_W = 242
export const IMAGE_H = 160
export const VIDEO_W = 318
export const VIDEO_H = 180
export const PORT_Y = 0.5

export const isImage = (shape?: TLShape): shape is ImageShape => shape?.type === 'studio-image'
export const isVideo = (shape?: TLShape): shape is VideoShape => shape?.type === 'studio-video'
export const isMedia = (shape: TLShape): shape is MediaShape => isImage(shape) || isVideo(shape)

export const STATUS_LABEL: Record<VideoStatus, string> = {
  idle: '待生成', submitting: '提交中', queued: '排队中', running: '生成中',
  succeeded: '已生成', failed: '生成失败', paused: '查询暂停',
}

type BoardActions = {
  sourceId: string | null
  startWire: (event: PointerEvent<HTMLButtonElement>, imageId: TLShapeId) => void
  selectSource: (imageId: TLShapeId) => void
  connect: (videoId: TLShapeId) => void
}

export const BoardActionsContext = createContext<BoardActions | null>(null)

export function imageLinks(editor: Editor, videoId: TLShapeId) {
  return editor.getBindingsToShape<TLArrowBinding>(videoId, 'arrow').flatMap((target) => {
    const arrow = editor.getShape(target.fromId)
    const role = arrow?.meta.studioRole
    if (target.props.terminal !== 'end' || !['image', 'first_frame', 'reference_image'].includes(String(role))) return []
    const source = editor.getBindingsFromShape<TLArrowBinding>(target.fromId, 'arrow')
      .find((binding) => binding.props.terminal === 'start')
    const image = source && editor.getShape(source.toId)
    if (!isImage(image)) return []
    return [{ image, role: String(role), edgeId: target.fromId, order: Number(arrow?.meta.connectedAt) || 0 }]
  }).sort((left, right) => left.order - right.order || left.edgeId.localeCompare(right.edgeId))
}

export function videoMode(shape: VideoShape, links: ReturnType<typeof imageLinks>): VideoMode {
  if (shape.meta.studioMode === 'frames' || shape.meta.studioMode === 'reference') return shape.meta.studioMode
  return links.some((link) => link.role === 'first_frame') ? 'frames' : 'reference'
}

export function requestKey(shape: VideoShape, links: ReturnType<typeof imageLinks>) {
  const frames = videoMode(shape, links) === 'frames'
  return JSON.stringify([
    shape.props.prompt.trim(),
    shape.props.duration,
    shape.props.resolution,
    frames ? 'adaptive' : shape.props.ratio,
    links.map(({ image }, index) => [frames ? (index === 0 ? 'first_frame' : 'last_frame') : 'reference_image', image.props.assetId]),
  ])
}

function indicator(shape: MediaShape) {
  const path = new Path2D()
  path.roundRect(0, 0, shape.props.w, shape.props.h, 15)
  return path
}

const stop = (event: { stopPropagation: () => void }) => event.stopPropagation()

function ImageCard({ shape }: { shape: ImageShape }) {
  const editor = useEditor()
  const actions = useContext(BoardActionsContext)!
  return (
    <HTMLContainer className="node-container" style={{ width: shape.props.w, height: shape.props.h }}>
      <article className="image-node" aria-label="图片节点" title={shape.props.name}>
        <img src={imageUrl(shape.props.assetId)} alt={shape.props.name} draggable={false} onLoad={(event) => {
          const { naturalWidth, naturalHeight } = event.currentTarget
          if (!naturalWidth || !naturalHeight) return
          const scale = Math.min(350 / naturalWidth, 260 / naturalHeight)
          const w = Math.max(1, Math.round(naturalWidth * scale))
          const h = Math.max(1, Math.round(naturalHeight * scale))
          if (shape.props.w === w && shape.props.h === h) return
          editor.run(() => editor.updateShape<ImageShape>({id: shape.id, type: shape.type, props: {w, h}}), {history: 'ignore'})
        }} />
        <button type="button"
          className={'port port-output' + (actions.sourceId === shape.id ? ' port-active' : '')}
          aria-label="连接图片输出" title="拖到视频节点"
          onPointerDown={(event) => actions.startWire(event, shape.id)}
          onClick={(event) => { event.stopPropagation(); if (event.detail === 0) actions.selectSource(shape.id) }} />
      </article>
    </HTMLContainer>
  )
}

function VideoCard({ shape }: { shape: VideoShape }) {
  const editor = useEditor()
  const actions = useContext(BoardActionsContext)!
  const selected = useValue('video selected', () => editor.getSelectedShapeIds().includes(shape.id), [editor, shape.id])
  const connected = useValue('video has inputs', () => imageLinks(editor, shape.id).length > 0, [editor, shape.id])
  const status = shape.props.status
  return (
    <HTMLContainer className="node-container" style={{ width: shape.props.w, height: shape.props.h }}>
      <article className={'video-node' + (selected ? ' node-selected' : '')} aria-label="视频节点">
        <div className="video-node-label"><span className="node-type-icon video-icon" aria-hidden="true" />视频</div>
        {shape.props.outputUrl ? (
          <video className="video-preview" controls={selected} playsInline preload="metadata" src={shape.props.outputUrl}
            onPointerDown={selected ? stop : undefined} />
        ) : (
          <div className="video-preview video-placeholder">
            <span className="preview-play" aria-hidden="true">▷</span>
            {status !== 'idle' && <span>{STATUS_LABEL[status]}</span>}
          </div>
        )}
        <button type="button" className={'port port-input' + (connected ? ' port-connected' : '') + (actions.sourceId ? ' port-ready' : '')}
          data-input-id={shape.id} aria-label="连接视频素材" title="连接图片素材"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); actions.connect(shape.id) }} />
      </article>
    </HTMLContainer>
  )
}

export function VideoEditor({ editor, shape, generate, resume, notify }: {
  editor: Editor; shape: VideoShape
  generate: (id: TLShapeId) => void
  resume: (id: TLShapeId) => void
  notify: (message: string) => void
}) {
  const panel = useRef<HTMLElement>(null)
  useEffect(() => {
    const element = panel.current
    if (!element) return
    const observer = new ResizeObserver(() => {
      const bounds = editor.getShapePageBounds(shape.id)
      if (!bounds) return
      const topLeft = editor.pageToScreen({x: bounds.x, y: bounds.y})
      const bottomRight = editor.pageToScreen({x: bounds.maxX, y: bounds.maxY})
      const rect = element.getBoundingClientRect()
      if (bottomRight.x < rect.left || topLeft.x > rect.right) return
      const overlap = bottomRight.y - rect.top + 24
      if (overlap <= 0) return
      const camera = editor.getCamera()
      editor.setCamera({x: camera.x, y: camera.y - overlap / camera.z, z: camera.z})
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [editor, shape.id])

  const links = useValue('video assets', () => imageLinks(editor, shape.id), [editor, shape.id])
  const mode = videoMode(shape, links)
  const frames = mode === 'frames'
  const settings = shape.props
  const busy = ['submitting', 'queued', 'running'].includes(settings.status)
  const stale = Boolean(settings.outputUrl && settings.requestKey !== requestKey(shape, links))
  const update = (props: Partial<VideoProps>) => editor.updateShape<VideoShape>({id: shape.id, type: shape.type, props})
  function setMode(next: VideoMode) {
    if (next === 'frames' && links.length > 2) {
      notify('首尾帧最多使用两张图片。请先移除多余素材。')
      return
    }
    editor.updateShape({id: shape.id, type: shape.type, meta: {...shape.meta, studioMode: next}})
  }
  function swap() {
    const [first, last] = links
    if (!first || !last) return
    editor.markHistoryStoppingPoint('交换首尾帧')
    editor.updateShapes([last, first].map((link, order) => {
      const edge = editor.getShape(link.edgeId)!
      return {id: edge.id, type: 'arrow' as const, meta: {...edge.meta, connectedAt: Date.now() + order}}
    }))
  }
  return (
    <section className="video-editor" aria-label="视频设置" ref={panel}>
      <header className="video-editor-header">
        <span><span className="node-type-icon video-icon" aria-hidden="true" /> 视频设置</span>
        <span className="video-model">Seedance 2.5</span>
      </header>
      {(links.length > 0 || frames) && <div className="editor-assets" aria-label="已连接图片">
        {links.map(({image, edgeId}, index) => {
          const label = frames ? (index === 0 ? '首帧' : '尾帧') : '图 ' + (index + 1)
          return <div className="editor-asset" key={edgeId} title={image.props.name}>
            <img src={imageUrl(image.props.assetId)} alt={label} draggable={false} />
            <span>{label}</span>
            <button type="button" aria-label={'移除' + label} onClick={() => editor.deleteShape(edgeId)}>×</button>
          </div>
        })}
        {frames && links.length < 2 && <span className="asset-hint">{links.length ? '可再连接一张尾帧' : '连接图片作为首帧'}</span>}
        {frames && links.length === 2 && <button type="button" className="swap-frames" onClick={swap}>交换首尾</button>}
      </div>}
      <textarea className="node-prompt" aria-label="视频提示词" placeholder="描述镜头、动作和节奏…" value={settings.prompt}
        onChange={(event) => update({prompt: event.target.value})} />
      <footer className="video-footer">
        <div className="video-settings">
          <select aria-label="参考模式" value={mode} onChange={(event) => setMode(event.target.value as VideoMode)}>
            <option value="reference">智能参考</option><option value="frames">首尾帧</option>
          </select>
          <select aria-label="视频画幅" disabled={frames} value={frames ? 'adaptive' : settings.ratio}
            onChange={(event) => update({ratio: event.target.value})}>
            {frames && <option value="adaptive">随首帧</option>}
            {['16:9', '9:16', '3:4', '4:3', '1:1', '21:9'].map((item) => <option key={item}>{item}</option>)}
          </select>
          <select aria-label="视频清晰度" value={settings.resolution} onChange={(event) => update({resolution: event.target.value})}>
            {['480p', '720p', '1080p'].map((item) => <option key={item}>{item}</option>)}
          </select>
          <select aria-label="视频时长" value={settings.duration} onChange={(event) => update({duration: Number(event.target.value)})}>
            {Array.from({length: 27}, (_, index) => index + 4).map((seconds) => <option value={seconds} key={seconds}>{seconds} 秒</option>)}
          </select>
        </div>
        <div className="video-run">
          <span className="task-summary" data-status={settings.status} title={settings.error || settings.taskId || undefined}>
            <i aria-hidden="true" />{stale && !busy && settings.status === 'succeeded' ? '待更新' : STATUS_LABEL[settings.status]}
          </span>
          {settings.outputUrl && <a className="node-download" href={settings.outputUrl} download>下载</a>}
          {settings.status === 'paused'
            ? <button type="button" className="button-primary" onClick={() => resume(shape.id)}>继续查询</button>
            : <button type="button" className="button-primary" disabled={busy || !settings.prompt.trim() || (frames && !links.length)}
                onClick={() => generate(shape.id)}>{settings.outputUrl ? '重新生成' : '生成视频'}</button>}
        </div>
      </footer>
      {settings.error && <p className="node-error" role="status">{settings.error}</p>}
    </section>
  )
}

export class ImageShapeUtil extends BaseBoxShapeUtil<ImageShape> {
  static override type = 'studio-image' as const
  static override props = { w: T.number, h: T.number, assetId: T.string, name: T.string }

  override getDefaultProps(): ImageProps {
    return { w: IMAGE_W, h: IMAGE_H, assetId: '', name: '' }
  }
  override canResize() { return false }
  override hideRotateHandle() { return true }
  override component(shape: ImageShape) { return <ImageCard shape={shape} /> }
  override getIndicatorPath(shape: ImageShape) { return indicator(shape) }
}

export class VideoShapeUtil extends BaseBoxShapeUtil<VideoShape> {
  static override type = 'studio-video' as const
  static override props = {
    w: T.number, h: T.number, prompt: T.string, duration: T.number, resolution: T.string, ratio: T.string,
    status: T.literalEnum('idle', 'submitting', 'queued', 'running', 'succeeded', 'failed', 'paused'),
    outputUrl: T.string, taskId: T.string, requestKey: T.string, error: T.string,
  }

  override getDefaultProps(): VideoProps {
    return {
      w: VIDEO_W, h: VIDEO_H, prompt: '', duration: 5, resolution: '720p', ratio: '16:9',
      status: 'idle', outputUrl: '', taskId: '', requestKey: '', error: '',
    }
  }
  override canResize() { return false }
  override hideRotateHandle() { return true }
  override component(shape: VideoShape) { return <VideoCard shape={shape} /> }
  override getIndicatorPath(shape: VideoShape) { return indicator(shape) }
}
