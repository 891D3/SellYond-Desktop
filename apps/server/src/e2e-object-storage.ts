/**
 * E2E 专用对象存储替身，只替代远程 OSS 网络调用。
 * 应用会话、组织权限、商品媒体表和 HTTP 上传/读取/删除接口均保持真实执行。
 */
export class E2EObjectStorage {
  private readonly objects = new Map<string, { bytes: ArrayBuffer; contentType: string }>()

  /** 保存图片字节，模拟 OSS 对唯一对象键的持久化写入。 */
  async put(objectKey: string, file: Blob, contentType: string) {
    this.objects.set(objectKey, {
      bytes: await file.arrayBuffer(),
      contentType,
    })
  }

  /** 返回对象响应体，使浏览器仍通过真实受授权 API 渲染图片。 */
  async get(objectKey: string) {
    const object = this.objects.get(objectKey)
    if (!object) return new Response(null, { status: 404 })
    return new Response(object.bytes, {
      headers: { 'Content-Type': object.contentType },
    })
  }

  /** 删除对象字节，供媒体移除与替换路径验证。 */
  async delete(objectKey: string) {
    this.objects.delete(objectKey)
  }
}
