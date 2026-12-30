import { expect, test } from '@playwright/test'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const output = join(process.cwd(), '.output/chrome-mv3')

test('unpacked MV3 manifest references packaged pages, worker, icons and locales', () => {
  const manifest = JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8'))
  expect(manifest.manifest_version).toBe(3)
  expect(manifest.permissions).toEqual(['storage'])
  expect(manifest.optional_host_permissions).toEqual(['http://*/*', 'https://*/*'])
  expect(manifest.host_permissions).toBeUndefined()
  expect(manifest.content_scripts).toBeUndefined()
  expect(manifest.action.default_popup).toBe('popup.html')
  expect(manifest.options_ui.page).toBe('options.html')
  expect(manifest.background.service_worker).toBe('background.js')
  for (const path of [manifest.action.default_popup, manifest.options_ui.page, manifest.background.service_worker,
    ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon)]) {
    expect(statSync(join(output, path)).isFile()).toBe(true)
  }
  for (const lang of [manifest.default_locale, 'zh_CN']) {
    const messages = JSON.parse(readFileSync(join(output, '_locales', lang, 'messages.json'), 'utf8'))
    for (const field of ['name', 'description']) {
      const match = /^__MSG_(\w+)__$/.exec(manifest[field])
      expect(match).toBeTruthy()
      expect(messages[match![1]].message).toBeTruthy()
    }
  }
})
