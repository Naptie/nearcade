import { z } from 'zod';

import {
  bilingual,
  dateTimeSchema,
  shopIdParamSchema,
  userIdSchema,
  userSummarySchema
} from './common';

export const imageAssetIdSchema = z
  .string()
  .describe(bilingual('图片资源 ID。', 'Image asset ID.'));

export const imageIdParamSchema = z.object({
  imageId: imageAssetIdSchema
});

export const imageStorageProviderSchema = z
  .enum(['s3', 'leancloud'])
  .describe(bilingual('图片存储提供商。', 'Image storage provider.'));

/**
 * Where an image's bytes live.
 *
 * The storage layer's own bookkeeping: the backend the object was uploaded
 * to, the key it was uploaded under, and the id the backend knows it by. The
 * server needs all three to delete the object again — and nothing else does.
 */
const imageStorageFieldsShape = {
  storageProvider: imageStorageProviderSchema,
  storageKey: z.string().describe(bilingual('存储键。', 'Storage key.')),
  storageObjectId: z
    .string()
    .nullable()
    .optional()
    .describe(bilingual('远端存储对象 ID。', 'Remote storage object ID.'))
};

/**
 * An image as the API returns it.
 *
 * The storage bookkeeping is not part of it: a consumer renders the `url` and
 * refers to the image by its `id`. Which backend holds the bytes is decided
 * when the image is uploaded, and it changes when the deployment moves — so
 * publishing it would be publishing a decision the consumer cannot make and
 * cannot rely on.
 */
export const imageAssetSchema = z
  .object({
    id: imageAssetIdSchema,
    shopId: shopIdParamSchema.shape.id
      .optional()
      .describe(bilingual('关联店铺 ID。', 'Associated shop ID.')),
    commentId: z.string().optional().describe(bilingual('关联评论 ID。', 'Associated comment ID.')),
    postId: z.string().optional().describe(bilingual('关联帖子 ID。', 'Associated post ID.')),
    announcementId: z
      .string()
      .optional()
      .describe(bilingual('关联公告 ID。', 'Associated announcement ID.')),
    deleteRequestId: z
      .string()
      .optional()
      .describe(bilingual('关联删除申请 ID。', 'Associated delete request ID.')),
    userId: userIdSchema
      .nullable()
      .optional()
      .describe(bilingual('关联用户 ID。', 'Associated user ID.')),
    universityId: z
      .string()
      .nullable()
      .optional()
      .describe(bilingual('关联大学 ID。', 'Associated university ID.')),
    clubId: z
      .string()
      .nullable()
      .optional()
      .describe(bilingual('关联社团 ID。', 'Associated club ID.')),
    url: z.string().describe(bilingual('图片 URL。', 'Image URL.')),
    uploadedBy: userIdSchema.nullable().describe(bilingual('上传者用户 ID。', 'Uploader user ID.')),
    uploader: userSummarySchema
      .optional()
      .describe(bilingual('上传者信息（摘要）。', 'Uploader summary (projected fields).')),
    uploadedAt: dateTimeSchema(bilingual('上传时间。', 'Upload time.'))
  })
  .describe(bilingual('图片资源。', 'Image asset.'));

/**
 * A stored image: the published shape plus the storage bookkeeping.
 *
 * The collection keeps this, so the server can find and delete the bytes it
 * uploaded — the published shape alone would not say where they are.
 */
export const imageDocumentSchema = imageAssetSchema.extend(imageStorageFieldsShape);

/**
 * An optional field of the upload form.
 *
 * The `.optional()` in front of the transform is load-bearing. Zod 4 decides
 * whether an object key may be *missing* from the field's input optionality,
 * not from the values the field happens to accept: a field written as
 * `z.union([...]).transform(...)` accepts `undefined` when it is present, but
 * the object still treats the key as required and refuses a request that omits
 * it with "expected nonoptional, received undefined".
 */
const optionalTrimmedString = (description: string) =>
  z
    .union([z.string(), z.null(), z.undefined()])
    .optional()
    .transform((value) => {
      const trimmed = value?.trim();
      return trimmed ? trimmed : undefined;
    })
    .describe(description);

const optionalPositiveIntegerInput = (description: string) =>
  z
    .union([z.string(), z.number(), z.null(), z.undefined()])
    .optional()
    .transform((value) => {
      if (value === null || value === undefined || value === '') return undefined;
      return typeof value === 'number' ? value : Number(value);
    })
    .pipe(z.union([z.number().int().positive(), z.undefined()]))
    .describe(description);

export const imageDraftKindSchema = z
  .enum([
    'post',
    'announcement',
    'post-comment',
    'shop-comment',
    'shop-delete-request',
    'delete-request-comment'
  ])
  .describe(bilingual('草稿图片用途。', 'Draft image purpose.'));

export const imageDraftOrganizationTypeSchema = z
  .enum(['university', 'club'])
  .describe(bilingual('草稿所属组织类型。', 'Organization type for a draft image.'));

/**
 * The owner and draft references an image may carry.
 *
 * Exported as a shape because two schemas describe the same form fields: the
 * one the upload handler re-parses after merging in the query-string
 * fallbacks, and the one the contract publishes. Sharing the definitions is
 * what keeps the published contract from advertising a wider vocabulary than
 * the handler accepts — the contract used to declare `draftKind` and
 * `organizationType` as arbitrary strings.
 */
export const imageOwnerFieldsShape = {
  shopId: optionalPositiveIntegerInput(bilingual('关联店铺 ID。', 'Associated shop ID.')),
  commentId: optionalTrimmedString(bilingual('关联评论 ID。', 'Associated comment ID.')),
  postId: optionalTrimmedString(bilingual('关联帖子 ID。', 'Associated post ID.')),
  announcementId: optionalTrimmedString(bilingual('关联公告 ID。', 'Associated announcement ID.')),
  deleteRequestId: optionalTrimmedString(
    bilingual('关联删除申请 ID。', 'Associated delete request ID.')
  ),
  draftKind: z
    .union([z.string(), z.null(), z.undefined()])
    .optional()
    .transform((value) => value?.trim() || undefined)
    .pipe(z.union([imageDraftKindSchema, z.undefined()]))
    .describe(bilingual('草稿图片用途。', 'Draft image purpose.')),
  organizationType: z
    .union([z.string(), z.null(), z.undefined()])
    .optional()
    .transform((value) => value?.trim() || undefined)
    .pipe(z.union([imageDraftOrganizationTypeSchema, z.undefined()]))
    .describe(bilingual('草稿所属组织类型。', 'Organization type for a draft image.')),
  organizationId: optionalTrimmedString(
    bilingual('草稿所属组织 ID。', 'Organization ID for a draft image.')
  )
};

export const imageUploadFormDataSchema = z
  .object({
    file: z
      .instanceof(File)
      .refine((file) => file.type.startsWith('image/'), 'Only image files are allowed'),
    ...imageOwnerFieldsShape
  })
  .superRefine((value, ctx) => {
    const ownerCount = [
      value.shopId,
      value.commentId,
      value.postId,
      value.announcementId,
      value.deleteRequestId
    ].filter((item) => item !== undefined).length;

    if (ownerCount > 1) {
      ctx.addIssue({
        code: 'custom',
        message: 'Images can only belong to one owner at a time',
        path: ['shopId']
      });
    }
  });

export const imageUploadRequestSchema = z.object({
  file: z
    .string()
    .describe(bilingual('要上传的图片文件。', 'Image file to upload.'))
    .meta({ override: { type: 'string', format: 'binary' } }),
  shopId: z.int().positive().optional().describe(bilingual('关联店铺 ID。', 'Associated shop ID.')),
  commentId: z.string().optional().describe(bilingual('关联评论 ID。', 'Associated comment ID.')),
  postId: z.string().optional().describe(bilingual('关联帖子 ID。', 'Associated post ID.')),
  announcementId: z
    .string()
    .optional()
    .describe(bilingual('关联公告 ID。', 'Associated announcement ID.')),
  deleteRequestId: z
    .string()
    .optional()
    .describe(bilingual('关联删除申请 ID。', 'Associated delete request ID.')),
  draftKind: imageDraftKindSchema.optional(),
  organizationType: imageDraftOrganizationTypeSchema.optional(),
  organizationId: z
    .string()
    .optional()
    .describe(bilingual('草稿所属组织 ID。', 'Organization ID for a draft image.'))
});

export const avatarUploadFormDataSchema = z.object({
  file: z
    .instanceof(File)
    .refine((file) => file.type.startsWith('image/'), 'Only image files are allowed')
});

export const imageUploadProgressEventSchema = z.object({
  phase: z.literal('uploading').describe(bilingual('上传阶段。', 'Upload phase.')),
  progress: z
    .number()
    .min(0)
    .max(1)
    .describe(
      bilingual(
        '服务端上传到对象存储的进度，范围为 0 到 1。',
        'Server-to-object-storage progress from 0 to 1.'
      )
    )
});

export const imageUploadDoneEventSchema = z.object({
  phase: z.literal('done').describe(bilingual('上传阶段。', 'Upload phase.')),
  imageId: imageAssetIdSchema.describe(bilingual('新图片 ID。', 'New image ID.')),
  url: z.string().describe(bilingual('上传后的图片 URL。', 'Uploaded image URL.')),
  storageProvider: imageStorageProviderSchema,
  storageKey: z.string().describe(bilingual('存储键。', 'Storage key.')),
  storageObjectId: z
    .string()
    .nullable()
    .optional()
    .describe(bilingual('远端存储对象 ID。', 'Remote storage object ID.'))
});

export const imageUploadErrorEventSchema = z.object({
  phase: z.literal('error').describe(bilingual('上传阶段。', 'Upload phase.')),
  message: z.string().describe(bilingual('上传失败信息。', 'Upload failure message.'))
});

export const imageUploadEventSchema = z
  .union([imageUploadProgressEventSchema, imageUploadDoneEventSchema, imageUploadErrorEventSchema])
  .describe(
    bilingual(
      '图片上传事件。响应为 NDJSON，每行一个事件对象。',
      'Image upload event. The response is NDJSON with one event object per line.'
    )
  );

export const imageUploadResponseSchema = imageUploadEventSchema;
