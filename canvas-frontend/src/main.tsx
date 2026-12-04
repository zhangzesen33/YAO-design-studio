import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChangeEvent, DragEvent, PointerEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { Tldraw, createShapeId, useValue, type Editor, type TLArrowBinding, type TLShapeId } from 'tldraw'
import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite'
import 'tldraw/tldraw.css'
import './styles.css'
import { api, imageUrl, postForm, postJson, type BoardRecord, type BoardSummary, type ImageAsset, type Task } from './api'
import {
  BoardActionsContext, ImageShapeUtil, VideoShapeUtil, IMAGE_W, IMAGE_H,
  PORT_Y, VIDEO_W, VIDEO_H, VideoEditor, imageLinks, isImage, isMedia, isVideo, requestKey, videoMode,
  type ImageShape, type VideoShape,
} from './nodes'

const shapeUtils = [ImageShapeUtil, VideoShapeUtil]
const nativeMediaTypes: string[] = []
const editorOptions = { createTextOnCanvasDoubleClick: false }
const assetUrls = getAssetUrlsByImport()
const titleSrc = '/figma-assets/title-yaosheji.svg'
const projectPath = (id: string) => '/api/canvas/projects/' + id
const errorText = (error: unknown) => error instanceof Error ? error.message : '操作暂时无法完成。'
const isActive = (shape: VideoShape) => ['queued', 'running'].includes(shape.props.status)

function CanvasLibrary() {
  const [projects, setProjects] = useState<BoardSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    api<{ projects: BoardSummary[] }>('/api/canvas/projects')
      .then(({ projects }) => setProjects(projects)).catch((error) => setError(errorText(error)))
      .finally(() => setLoading(false))
  }, [])

  async function create() {
    setCreating(true)
    setError('')
    try {
      const project = await postJson<BoardSummary>('/api/canvas/projects', {})
      location.assign('/canvas/' + project.id)
    } catch (error) {
      setError(errorText(error))
      setCreating(false)
    }
  }

  return (
    <main className="library">
      <img className="library-title" src={titleSrc} width="492" height="72" alt="要设计 视频工作台" />
      <nav className="studio-tabs" aria-label="工作台模式">
        <a href="/">生成</a><a href="/canvas" aria-current="page">画布</a>
      </nav>
      <div className={'project-grid' + (projects.length ? '' : ' project-grid-empty')}>
        <button className="project-card add-project" onClick={create} disabled={creating}>
          <img src="/figma-assets/canvas-add.svg" width="32" height="32" alt="" />
          {creating ? '正在创建…' : '新建画布'}
        </button>
        {projects.map((project) => (
          <a className={'project-card saved-project' + (project.cover ? ' project-with-cover' : '')}
            href={'/canvas/' + project.id} key={project.id}>
            {project.cover && <img src={imageUrl(project.cover)} alt="" loading="lazy" />}
            <span>{project.name}</span>
          </a>
        ))}
      </div>
      {loading && <p className="library-message" role="status">正在读取画布…</p>}
      {error && <p className="library-message error-text" role="alert">{error}</p>}
    </main>
  )
}

type Point = { x: number; y: number }
type Wire = { from: Point; to: Point }
type SaveState = 'saved' | 'saving' | 'error'

function Board({ project }: { project: BoardRecord }) {
  const [editor, setEditor] = useState<Editor | null>(null)
  const [name, setName] = useState(project.name)
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [sourceId, setSourceId] = useState<TLShapeId | null>(null)
  const [wire, setWire] = useState<Wire | null>(null)
  const [notice, setNotice] = useState('')
  const [uploading, setUploading] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const selectedSource = useRef<TLShapeId | null>(null)
  const startPointer = useRef<(Point & { id: number }) | null>(null)
  const revision = useRef(project.revision)
  const title = useRef(project.name)
  const dirty = useRef(false)
  const saveTimer = useRef<number | undefined>(undefined)
  const pollErrors = useRef(new Map<string, number>())
  const savePromise = useRef<Promise<void> | null>(null)
  const noticeTimer = useRef<number | undefined>(undefined)
  const inflightTasks = useRef(new Set<string>())

  const notify = useCallback((message: string) => {
    setNotice(message)
    window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(''), 5200)
  }, [])

  const mount = useCallback((instance: Editor) => {
    if (project.snapshot) instance.loadSnapshot(project.snapshot)
    instance.selectNone()
    instance.updateInstanceState({ isGridMode: true })
    instance.registerExternalContentHandler('text', async () => {})
    instance.run(() => {
      for (const shape of instance.getCurrentPageShapes()) {
        if (!isVideo(shape)) continue
        const links = imageLinks(instance, shape.id)
        if (shape.meta.studioMode == null && links.some((link) => link.role === 'first_frame')) {
          instance.updateShape({id: shape.id, type: shape.type, meta: {...shape.meta, studioMode: 'frames'}})
        }
        if (shape.props.h !== VIDEO_H || shape.props.w !== VIDEO_W || shape.props.status === 'submitting') {
          instance.updateShape<VideoShape>({
            id: shape.id, type: shape.type,
            props: {
              w: VIDEO_W, h: VIDEO_H,
              ...(shape.props.status === 'submitting'
                ? { status: 'failed', error: '提交结果未返回。请核对网关任务后再试。' } as const : {}),
            },
          })
        }
        for (const link of links) {
          for (const binding of instance.getBindingsFromShape<TLArrowBinding>(link.edgeId, 'arrow')) {
            if (binding.props.normalizedAnchor.y !== PORT_Y) {
              instance.updateBinding<TLArrowBinding>({id: binding.id, type: 'arrow',
                props: {normalizedAnchor: {...binding.props.normalizedAnchor, y: PORT_Y}}})
            }
          }
        }
      }
    }, { history: 'ignore' })
    setEditor(instance)
  }, [project.snapshot])

  const save = useCallback(() => {
    if (!editor) return Promise.resolve()
    window.clearTimeout(saveTimer.current)
    if (savePromise.current) return savePromise.current
    if (!dirty.current) return Promise.resolve()
    savePromise.current = (async () => {
      while (dirty.current) {
        dirty.current = false
        const cover = editor.getCurrentPageShapes().find(isImage)?.props.assetId || ''
        try {
          const result = await postJson<BoardSummary>(projectPath(project.id), {
            name: title.current, revision: revision.current, cover, snapshot: editor.getSnapshot(),
          })
          revision.current = result.revision
        } catch (error) {
          dirty.current = true
          setSaveState('error')
          notify(errorText(error))
          throw error
        }
      }
      setSaveState('saved')
    })().finally(() => { savePromise.current = null })
    return savePromise.current
  }, [editor, project.id, notify])

  const scheduleSave = useCallback(() => {
    dirty.current = true
    setSaveState('saving')
    window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => { void save().catch(() => {}) }, 420)
  }, [save])

  useEffect(() => {
    if (!editor) return
    const unsubscribe = editor.store.listen(scheduleSave, { scope: 'document' })
    const detachCleanup = editor.sideEffects.registerAfterDeleteHandler('binding', (binding) => {
      if (binding.type !== 'arrow') return
      const shape = editor.getShape(binding.fromId)
      if (shape?.meta.studioRole) editor.deleteShape(shape.id)
    })
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirty.current && !savePromise.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      unsubscribe()
      detachCleanup()
      window.clearTimeout(saveTimer.current)
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [editor, scheduleSave])

  const selectSource = useCallback((id: TLShapeId | null) => {
    selectedSource.current = id
    setSourceId(id)
  }, [])

  const connect = useCallback((videoId: TLShapeId) => {
    if (!editor || !selectedSource.current) {
      notify('先选择图片节点的输出端口。')
      return
    }
    const image = editor.getShape(selectedSource.current)
    const video = editor.getShape(videoId)
    if (!isImage(image) || !isVideo(video)) { selectSource(null); return }
    const links = imageLinks(editor, videoId)
    if (links.some((link) => link.image.id === image.id)) {
      notify('这份图片已经接到该端口。')
      selectSource(null)
      return
    }
    const frames = videoMode(video, links) === 'frames'
    const limit = frames ? 2 : 30
    if (links.length >= limit) {
      notify(frames ? '首尾帧最多连接两张图片。' : '智能参考最多连接 30 张图片。')
      selectSource(null)
      return
    }
    const arrowId = createShapeId()
    const start = { x: image.x + image.props.w, y: image.y + image.props.h * PORT_Y }
    const end = { x: video.x, y: video.y + video.props.h * PORT_Y }
    const props = { isExact: true, isPrecise: true, snap: 'none' as const }
    editor.markHistoryStoppingPoint('连接图片')
    editor.run(() => {
      editor.createShape({
        id: arrowId, type: 'arrow', x: start.x, y: start.y,
        meta: { studioRole: 'image', connectedAt: Math.max(Date.now(), (links.at(-1)?.order ?? 0) + 1) },
        props: { start: { x: 0, y: 0 }, end: { x: end.x - start.x, y: end.y - start.y },
          color: 'blue', size: 's', arrowheadEnd: 'arrow', bend: 0 },
      })
      editor.createBinding<TLArrowBinding>({
        type: 'arrow', fromId: arrowId, toId: image.id,
        props: { ...props, terminal: 'start', normalizedAnchor: { x: 1, y: PORT_Y } },
      })
      editor.createBinding<TLArrowBinding>({
        type: 'arrow', fromId: arrowId, toId: video.id,
        props: { ...props, terminal: 'end', normalizedAnchor: { x: 0, y: PORT_Y } },
      })
      editor.sendToBack([arrowId])
    })
    selectSource(null)
  }, [editor, selectSource, notify])

  useEffect(() => {
    function move(event: globalThis.PointerEvent) {
      const start = startPointer.current
      if (!start || start.id !== event.pointerId) return
      setWire({ from: start, to: { x: event.clientX, y: event.clientY } })
    }
    function release(event: globalThis.PointerEvent) {
      if (startPointer.current?.id !== event.pointerId) return
      startPointer.current = null
      setWire(null)
      const port = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-input-id]')
      if (port?.dataset.inputId) connect(port.dataset.inputId as TLShapeId)
    }
    function cancel() {
      startPointer.current = null
      setWire(null)
      selectSource(null)
    }
    function key(event: KeyboardEvent) { if (event.key === 'Escape') cancel() }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', release, true)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', key)
    }
  }, [connect, selectSource])

  function startWire(event: PointerEvent<HTMLButtonElement>, id: TLShapeId) {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    selectSource(id)
    const rect = event.currentTarget.getBoundingClientRect()
    startPointer.current = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, id: event.pointerId }
  }

  const updateTask = useCallback((id: TLShapeId, props: Partial<VideoShape['props']>) => {
    if (!editor || !isVideo(editor.getShape(id))) return
    editor.run(() => editor.updateShape<VideoShape>({ id, type: 'studio-video', props }), { history: 'ignore' })
  }, [editor])

  async function generate(id: TLShapeId) {
    if (!editor) return
    const shape = editor.getShape(id)
    if (!isVideo(shape) || ['submitting', 'queued', 'running', 'paused'].includes(shape.props.status)) return
    if (!shape.props.prompt.trim()) return
    const links = imageLinks(editor, id)
    const frames = videoMode(shape, links) === 'frames'
    if (frames && (links.length < 1 || links.length > 2)) {
      notify('首尾帧模式需要一到两张图片。')
      return
    }

    const form = new FormData()
    form.append('video_model', 'seedance-2.5')
    form.append('mode', frames ? 'frames' : links.length ? 'reference' : 'text')
    form.append('prompt', shape.props.prompt.trim())
    form.append('duration', String(shape.props.duration))
    form.append('resolution', shape.props.resolution)
    form.append('ratio', frames ? 'adaptive' : shape.props.ratio)
    if (frames) {
      form.append('first_frame_asset_id', links[0].image.props.assetId)
      if (links[1]) form.append('last_frame_asset_id', links[1].image.props.assetId)
    } else {
      for (const link of links) form.append('reference_image_asset_ids', link.image.props.assetId)
    }
    const submittedKey = requestKey(shape, links)
    updateTask(id, { status: 'submitting', taskId: '', error: '' })
    try {
      const result = await postForm<Task>('/api/generate', form)
      updateTask(id, { status: result.status === 'running' ? 'running' : 'queued', taskId: result.task_id })
      // Persist the submitted inputs separately from the last completed preview.
      const taskShape = editor.getShape<VideoShape>(id)
      if (isVideo(taskShape)) {
        editor.run(() => editor.updateShape({ id, type: 'studio-video', meta: { ...taskShape.meta, submittedKey } }),
          { history: 'ignore' })
      }
      await save().catch(() => {})
    } catch (error) {
      updateTask(id, { status: 'failed', error: errorText(error) })
    }
  }

  useEffect(() => {
    if (!editor) return
    let stopped = false
    function poll() {
      if (!editor) return
      const tasks = editor.getCurrentPageShapes().filter(isVideo).filter(isActive)
      const byTask = new Map<string, VideoShape[]>()
      for (const shape of tasks) {
        if (!shape.props.taskId) continue
        const group = byTask.get(shape.props.taskId) || []
        group.push(shape)
        byTask.set(shape.props.taskId, group)
      }
      for (const [taskId, shapes] of byTask) {
        if (inflightTasks.current.has(taskId)) continue
        inflightTasks.current.add(taskId)
        const body = new FormData()
        body.append('task_id', taskId)
        body.append('download', 'true')
        void postForm<Task>('/api/seedance/task', body).then((task) => {
          if (stopped) return
          pollErrors.current.delete(taskId)
          for (const previous of shapes) {
            const shape = editor.getShape(previous.id)
            if (!isVideo(shape) || shape.props.taskId !== taskId || !isActive(shape)) continue
            if (task.status === 'succeeded' && task.video_path_url?.startsWith('/files/')) {
              const saved = shape.meta.submittedKey
              updateTask(shape.id, { status: 'succeeded', outputUrl: task.video_path_url, error: '',
                requestKey: typeof saved === 'string' ? saved : '' })
            } else if (['failed', 'cancelled', 'expired'].includes(task.status)) {
              updateTask(shape.id, { status: 'failed', error: task.error_message || task.error_code ||
                (task.status === 'expired' ? '任务已过期。' : task.status === 'cancelled' ? '任务已取消。' : '网关未返回失败原因。') })
            } else if (task.status === 'queued' || task.status === 'running') {
              if (shape.props.status !== task.status) updateTask(shape.id, { status: task.status })
            } else {
              updateTask(shape.id, { status: 'paused', error: '模型网关未返回可识别的任务结果。' })
            }
          }
        }).catch((error) => {
          if (stopped) return
          const count = (pollErrors.current.get(taskId) || 0) + 1
          pollErrors.current.set(taskId, count)
          if (count < 3) return
          for (const shape of shapes) updateTask(shape.id, { status: 'paused', error: errorText(error) })
        }).finally(() => inflightTasks.current.delete(taskId))
      }
    }
    poll()
    const timer = window.setInterval(poll, 4000)
    return () => { stopped = true; window.clearInterval(timer) }
  }, [editor, updateTask])

  function nextPosition(width: number, height: number, anchor?: Point) {
    if (!editor) return { x: 0, y: 0 }
    if (anchor) return anchor
    const bounds = editor.getViewportPageBounds()
    const selected = editor.getSelectedShapes().find(isMedia)
    const minX = bounds.x + 36
    const maxX = Math.max(minX, bounds.maxX - width - 26)
    const preferredX = isImage(selected) ? selected.x + selected.props.w + 100
      : selected?.x ?? bounds.center.x - width / 2
    const x = Math.max(minX, Math.min(preferredX, maxX))
    let y = selected?.y ?? bounds.center.y - height / 2
    const shapes = editor.getCurrentPageShapes().filter(isMedia)
    for (;;) {
      const overlaps = shapes.filter((shape) =>
        x < shape.x + shape.props.w + 28 && x + width + 28 > shape.x &&
        y < shape.y + shape.props.h + 28 && y + height + 28 > shape.y)
      if (!overlaps.length) break
      y = Math.max(...overlaps.map((shape) => shape.y + shape.props.h)) + 48
    }
    return { x, y }
  }

  function addVideo() {
    if (!editor) return
    const id = createShapeId()
    editor.markHistoryStoppingPoint('创建视频节点')
    editor.createShape<VideoShape>({ id, type: 'studio-video', ...nextPosition(VIDEO_W, VIDEO_H) })
    editor.selectNone()
    if (editor.getViewportPageBounds().maxY < (editor.getShape(id)?.y || 0) + VIDEO_H) editor.zoomToFit()
  }

  async function upload(files: File[], anchor?: Point) {
    if (!editor || !files.length || uploading) return
    setUploading(true)
    let offset = 0
    try {
      for (const file of files) {
        if (!/^image\/(?:jpeg|png|webp)$/.test(file.type) && !/\.(?:jpe?g|png|webp)$/i.test(file.name)) {
          notify(file.name + ' 格式不支持，请使用 JPG、PNG 或 WebP。')
          continue
        }
        const form = new FormData()
        form.append('image', file)
        try {
          const asset = await postForm<ImageAsset>('/api/canvas/assets', form)
          const id = createShapeId()
          let w = IMAGE_W
          let h = IMAGE_H
          try {
            const bitmap = await createImageBitmap(file)
            const scale = Math.min(350 / bitmap.width, 260 / bitmap.height)
            w = Math.max(1, Math.round(bitmap.width * scale))
            h = Math.max(1, Math.round(bitmap.height * scale))
            bitmap.close()
          } catch { /* the image element can measure the original after it loads */ }
          const position = nextPosition(w, h, anchor && { x: anchor.x + offset, y: anchor.y })
          editor.markHistoryStoppingPoint('添加图片')
          editor.createShape<ImageShape>({ id, type: 'studio-image', ...position, props: { assetId: asset.id, name: asset.name, w, h } })
          editor.select(id)
          offset += w + 36
        } catch (error) { notify(errorText(error)) }
      }
    } finally { setUploading(false) }
  }

  useEffect(() => {
    function paste(event: ClipboardEvent) {
      if (!editor || event.defaultPrevented) return
      if (event.target instanceof Element && event.target.closest('textarea, input, [contenteditable="true"]')) return
      const active = document.activeElement
      if (active instanceof Element && active.closest('textarea, input, [contenteditable="true"]')) return
      const data = event.clipboardData
      if (!data) return
      const files = Array.from(data.files).filter((file) => file.type.startsWith('image/'))
      const images = files.length ? files : Array.from(data.items)
        .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
        .map((item) => item.getAsFile()).filter((file): file is File => Boolean(file))
      if (!images.length) return
      event.preventDefault()
      event.stopImmediatePropagation()
      void upload(images)
    }
    window.addEventListener('paste', paste, true)
    return () => window.removeEventListener('paste', paste, true)
  })

  function dropImages(event: DragEvent<HTMLDivElement>) {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    if (!editor) return
    const point = editor.screenToPage({ x: event.clientX, y: event.clientY })
    void upload(Array.from(event.dataTransfer.files), point)
  }

  function duplicate() {
    if (!editor) return
    const shapes = editor.getSelectedShapes().filter(isMedia)
    if (!shapes.length) return
    editor.markHistoryStoppingPoint('复制节点')
    const copies = shapes.map((shape) => {
      const offset = { id: createShapeId(), x: shape.x + 34, y: shape.y + 34 }
      if (isImage(shape)) return { ...offset, type: shape.type, props: shape.props }
      return { ...offset, type: shape.type, props: { ...shape.props, status: 'idle' as const, taskId: '',
        requestKey: '', outputUrl: '', error: '' }, meta: {studioMode: videoMode(shape, imageLinks(editor, shape.id))} }
    })
    editor.createShapes(copies)
    editor.select(...copies.map(({ id }) => id))
  }

  function deleteSelection() {
    if (!editor?.getSelectedShapeIds().length) return
    editor.markHistoryStoppingPoint('删除选中内容')
    editor.deleteShapes([...editor.getSelectedShapeIds()])
    selectSource(null)
  }

  async function back() {
    try { await save(); location.assign('/canvas') }
    catch { /* keep the active board open when a write failed */ }
  }

  function changeName(event: ChangeEvent<HTMLInputElement>) {
    title.current = event.target.value
    setName(event.target.value)
    scheduleSave()
  }

  const hasNodes = useValue('has workflow nodes', () => editor?.getCurrentPageShapes().some(isMedia) ?? false, [editor])
  const selectedVideo = useValue('selected video editor', () => {
    const ids = editor?.getSelectedShapeIds()
    const shape = ids?.length === 1 ? editor?.getShape(ids[0]) : undefined
    return isVideo(shape) ? shape : null
  }, [editor])
  const selection = useValue('current selection', () => editor?.getSelectedShapeIds().length ?? 0, [editor])
  const zoom = useValue('canvas zoom', () => editor?.getZoomLevel() ?? 1, [editor])
  const tool = useValue('canvas tool', () => editor?.getCurrentToolId() ?? 'select', [editor])

  return (
    <main className="board-shell">
      <header className="board-header">
        <div className="board-identity">
          <button type="button" className="header-back" onClick={() => void back()} aria-label="返回画布列表"><span aria-hidden="true">←</span> 画布</button>
          <span className="breadcrumb-divider" aria-hidden="true" />
          <input className="board-title" aria-label="画布名称" value={name} maxLength={80} onChange={changeName}
            onBlur={() => { if (!title.current.trim()) { title.current = '未命名画布'; setName(title.current); scheduleSave() } }}
            onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }} />
        </div>
        <div className="board-actions">
          <span className="save-state" role="status" data-state={saveState}>
            <i aria-hidden="true" />{saveState === 'saved' ? '已保存到本机' : saveState === 'saving' ? '保存中…' : '保存失败'}
          </span>
          {saveState === 'error' && <button type="button" className="toolbar-button" onClick={() => void save().catch(() => {})}>重试保存</button>}
          <button type="button" className="toolbar-button" disabled={uploading || !editor} onClick={() => picker.current?.click()}>
            <span className="node-type-icon image-icon" aria-hidden="true" />{uploading ? '添加中…' : '添加图片'}
          </button>
          <button type="button" className="button-primary add-video" disabled={!editor} onClick={addVideo}>
            <span className="node-type-icon video-icon" aria-hidden="true" />视频节点
          </button>
          <input ref={picker} type="file" hidden accept=".jpg,.jpeg,.png,.webp" multiple
            onChange={(event) => { void upload(Array.from(event.currentTarget.files || [])); event.currentTarget.value = '' }} />
        </div>
      </header>
      <div className="board-canvas" onDragOverCapture={(event) => {
        if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.stopPropagation() }
      }} onDropCapture={dropImages}>
        <BoardActionsContext.Provider value={{sourceId, startWire, selectSource, connect}}>
          <Tldraw shapeUtils={shapeUtils} assetUrls={assetUrls} options={editorOptions} hideUi onMount={mount}
            acceptedImageMimeTypes={nativeMediaTypes} acceptedVideoMimeTypes={nativeMediaTypes} />
        </BoardActionsContext.Provider>
        {editor && selectedVideo && <VideoEditor key={selectedVideo.id} editor={editor} shape={selectedVideo}
          notify={notify} generate={(id) => void generate(id)} resume={(id) => {
            const shape = editor.getShape(id)
            if (isVideo(shape)) {
              pollErrors.current.delete(shape.props.taskId)
              updateTask(id, {status: 'queued', error: ''})
            }
          }} />}
        {editor && !hasNodes && (
          <div className="empty-board">
            <div className="empty-board-symbol" aria-hidden="true"><span /><span /><span /></div>
            <h1>把参考图放上画布</h1>
            <p>拖入或粘贴图片，再连到视频节点。</p>
            <button type="button" className="toolbar-button" onClick={() => picker.current?.click()}>选择图片</button>
          </div>
        )}
        <div className="canvas-tools" aria-label="画布工具">
          <button type="button" aria-pressed={tool === 'select'} onClick={() => editor?.setCurrentTool('select')}>选择</button>
          <button type="button" aria-pressed={tool === 'hand'} onClick={() => editor?.setCurrentTool('hand')}>平移</button>
          <span className="tool-divider" />
          <button type="button" disabled={!selection} onClick={duplicate}>复制</button>
          <button type="button" disabled={!selection} onClick={deleteSelection}>删除</button>
        </div>
        <div className="canvas-zoom" aria-label="画布缩放">
          <button type="button" aria-label="缩小" onClick={() => editor?.zoomOut()}>−</button>
          <span>{Math.round(zoom * 100)}%</span>
          <button type="button" aria-label="放大" onClick={() => editor?.zoomIn()}>+</button>
          <span className="tool-divider" />
          <button type="button" onClick={() => editor?.zoomToFit()}>适应</button>
        </div>
        {wire && (
          <svg className="wire-preview" aria-hidden="true">
            <path d={`M ${wire.from.x} ${wire.from.y} C ${wire.from.x + 45} ${wire.from.y}, ${wire.to.x - 45} ${wire.to.y}, ${wire.to.x} ${wire.to.y}`} />
          </svg>
        )}
        {sourceId && !wire && <div className="wire-hint">连接到视频节点左侧的素材入口</div>}
        {notice && <div className="board-notice" role="status">{notice}</div>}
      </div>
    </main>
  )
}

function OpenBoard({ id }: { id: string }) {
  const [project, setProject] = useState<BoardRecord | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    api<BoardRecord>(projectPath(id)).then(setProject).catch((error) => setError(errorText(error)))
  }, [id])
  if (error) return <main className="board-loading"><p role="alert">{error}</p><a href="/canvas">返回画布列表</a></main>
  if (!project) return <main className="board-loading" role="status">正在打开画布…</main>
  return <Board project={project} />
}

const projectId = location.pathname.match(/^\/canvas\/([a-f0-9]{32})\/?$/)?.[1]
createRoot(document.getElementById('root')!).render(projectId ? <OpenBoard id={projectId} /> : <CanvasLibrary />)
