import { randomBytes, scryptSync } from 'node:crypto'
import {
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync
} from 'node:fs'
import { join, relative, basename, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, stringify } from 'yaml'

const ROOT = join(fileURLToPath(import.meta.url), '..', '..')

let secrets = {}

readFileSync(join(ROOT, 'secrets.env'))
  .toString()
  .trim()
  .split('\n')
  .map(i => {
    let [name, ...value] = i.split('=')
    secrets[name] = value.join('=')
  })

function merge(base, add, path) {
  for (let key in add) {
    if (!(key in base)) {
      base[key] = add[key]
    } else if (Array.isArray(base[key]) && Array.isArray(base[key])) {
      base[key] = base[key].concat(add[key])
    } else if (typeof base[key] === 'object' && typeof add[key] === 'object') {
      merge(base[key], add[key], `${path}.${key}`)
    } else {
      process.stderr.write(`Do not know how to merge key ${path}\n`)
      process.exit(1)
    }
  }
}

function hash(secret) {
  let salt = randomBytes(16)
  let key = scryptSync(secret, salt, 32)
  return `scrypt:${salt.toString('base64')}:${key.toString('base64')}`
}

function read(...parts) {
  let content = readFileSync(join(...parts)).toString()
  for (let name in secrets) {
    content = content
      .replaceAll(`$${name}_HASH`, () => hash(secrets[name]))
      .replaceAll('$' + name, secrets[name])
  }
  return content
}

function runLine(str) {
  return `          ${str} \\\n`
}

function generateService(file, input, uids, userLevel) {
  let name = basename(file, '.service')
  let yml = parse(input)

  if (yml.waitOnline) {
    yml.wants = (yml.wants ?? []).concat(['network-ping.service'])
    yml.after = (yml.after ?? []).concat(['network-ping.service'])
  }
  if (yml.podman) {
    let uid = yml.user ? uids[yml.user] : '0'
    if (!uid) throw new Error('User with uid not found')
    if (yml.podman.image.startsWith('docker.io/')) {
      yml.environment = (yml.environment ?? []).concat([
        'REGISTRY_AUTH_FILE="/usr/local/etc/docker-auth.json"'
      ])
    }
    yml.environment = (yml.environment ?? []).concat(['PODMAN_SYSTEMD_UNIT=%n'])
    yml.execStartPre = (yml.execStartPre ?? []).concat([
      `/bin/rm -f %t/%n.ctr-id`
    ])
    let run = `/bin/podman run \\\n`
    run += runLine('--pull=missing')
    run += runLine(`--cidfile=%t/%n.ctr-id`)
    run += runLine('--cgroups=no-conmon')
    run += runLine('--rm')
    run += runLine('--tz=local')
    run += runLine('--replace')
    if (yml.podman.readonly) run += runLine(`--read-only`)
    if (yml.podman.pod) run += runLine(`--pod ${yml.podman.pod}`)
    for (let i of yml.podman.ports ?? []) {
      run += runLine(`-p ${i}`)
    }
    for (let key in yml.podman.env ?? {}) {
      let value = yml.podman.env[key]
      if (value === null) {
        run += runLine(`-e ${key}`)
      } else if (typeof value === 'string') {
        run += runLine(`-e ${key}="${yml.podman.env[key]}"`)
      } else {
        run += runLine(`-e ${key}=${yml.podman.env[key]}`)
      }
    }
    for (let i of yml.podman.devices ?? []) {
      run += runLine(`--device ${i}`)
    }
    for (let i of yml.podman.annotations ?? []) {
      run += runLine(`--annotation ${i}`)
    }
    for (let i of yml.podman.volumes ?? []) {
      run += runLine(`-v ${i}`)
    }
    for (let i of yml.podman.cap_drop ?? []) {
      run += runLine(`--cap-drop ${i}`)
    }
    for (let i of yml.podman.cap_add ?? []) {
      run += runLine(`--cap-add ${i}`)
    }
    for (let i of yml.podman.security ?? []) {
      run += runLine(`--security-opt ${i}`)
    }
    for (let i of yml.podman.sysctls ?? []) {
      run += runLine(`--sysctl ${i}`)
    }
    for (let opt of ['network', 'pid', 'userns', 'user']) {
      if (yml.podman[opt]) run += runLine(`--${opt} ${yml.podman[opt]}`)
    }
    run += runLine(`--name ${name}`)
    run += runLine(`--label "io.containers.autoupdate=registry"`)
    run += `          ${yml.podman.image}`
    for (let i of yml.podman.command ?? []) {
      run += ` \\\n          ${i}`
    }
    yml.execStart = (yml.execStart ?? []).concat([run])
    yml.execStop = (yml.execStop ?? []).concat([
      `/bin/podman stop --ignore --cidfile=%t/%n.ctr-id`
    ])
    yml.execStopPost = (yml.execStopPost ?? []).concat([
      `/bin/podman rm -f --ignore --cidfile=%t/%n.ctr-id`
    ])
  }

  let service = `[Unit]\nDescription=${yml.desc}\n`
  if (yml.wants) service += `Wants=${yml.wants.join(' ')}\n`
  if (yml.after) service += `After=${yml.after.join(' ')}\n`
  if (yml.restart) service += 'StartLimitBurst=5\nStartLimitInterval=300s\n'

  service += `\n[Service]\n`
  if (yml.user) service += `User=${yml.user}\n`
  if (yml.group) service += `Group=${yml.group}\n`
  for (let i of yml.environmentFiles ?? []) {
    service += `EnvironmentFile=${i}\n`
  }
  for (let i of yml.environment ?? []) {
    service += `Environment=${i}\n`
  }
  for (let i of yml.execStartPre ?? []) {
    service += `ExecStartPre=${i}\n`
  }
  for (let i of yml.execStart ?? []) {
    service += `ExecStart=${i}\n`
  }
  for (let i of yml.execStop ?? []) {
    service += `ExecStop=${i}\n`
  }
  for (let i of yml.execStopPost ?? []) {
    service += `ExecStopPost=${i}\n`
  }
  if (yml.restart) {
    let restartType = yml.restart === true ? 'on-failure' : yml.restart
    service +=
      `Restart=${restartType}\n` +
      `RestartSec=3s\n` +
      `RestartSteps=1\n` +
      `RestartMaxDelaySec=60s`
  }

  if (!userLevel) {
    service += `\n[Install]\nWantedBy=multi-user.target\n`
  }
  return service
}

function setHomeUser(branch) {
  if (branch.path.startsWith('/home/') && !branch.user) {
    let name = branch.path.match(/\/home\/([^/]+)\//)[1]
    branch.user = { name }
    branch.group = { name }
  }
}

function processFile(path) {
  let dir = join(path, '..')
  let parsed = parse(read(path))
  if (parsed.disabled) return

  if (parsed.not_demo) {
    if (!process.env.DEMO) {
      parsed = { ...parsed, ...parsed.not_demo }
    }
    delete parsed.not_demo
  }

  if (parsed.demo) {
    if (process.env.DEMO) {
      parsed = { ...parsed, ...parsed.demo }
    }
    delete parsed.demo
  }

  let uids = {}
  for (let user of parsed.passwd?.users ?? []) {
    uids[user.name] = user.uid
  }

  for (let unit of parsed.systemd?.units ?? []) {
    if (!unit.contents) {
      let service
      if (existsSync(join(dir, unit.name + '.yml'))) {
        service = generateService(
          unit.name,
          read(dir, unit.name + '.yml'),
          uids
        )
      } else {
        service = read(dir, unit.name)
      }
      unit.contents = service
    }
  }

  for (let link of parsed.storage?.links ?? []) {
    setHomeUser(link)
  }

  for (let dir of parsed.storage?.directories ?? []) {
    setHomeUser(dir)
  }

  let autoUpdate = new Map()

  for (let file of parsed.storage?.files ?? []) {
    setHomeUser(file)
    if (!file.contents && !file.append && !file.file) {
      file.file = basename(file.path)
    }
    if (file.file) {
      let name = file.file
      delete file.file
      if (extname(file.path) === '.pp') {
        let data = readFileSync(join(dir, name))
        file.contents = {
          source: `data:;base64,${data.toString('base64')}`
        }
      } else if (existsSync(join(dir, name + '.yml'))) {
        let yml = parse(read(dir, name + '.yml'))
        if (yml.podman && file.path.startsWith('/home/')) {
          let user = file.path.match(/\/home\/([^/]+)\//)[1]
          let dockerAuth = yml.podman.image.startsWith('docker.io/')
          autoUpdate.set(user, (autoUpdate.get(user) ?? false) || dockerAuth)
        }
        file.contents = {
          inline: generateService(name, read(dir, name + '.yml'), uids, 'user')
        }
      } else {
        file.contents = {
          inline: read(dir, name)
        }
      }
    }
  }

  for (let [user, dockerAuth] of autoUpdate) {
    parsed.storage.links = (parsed.storage.links ?? []).concat([
      {
        path: `/home/${user}/.config/systemd/user/default.target.wants/podman-auto-update.timer`,
        target: '/usr/lib/systemd/user/podman-auto-update.timer',
        hard: false,
        user: { name: user },
        group: { name: user }
      }
    ])
    parsed.storage.directories = (parsed.storage.directories ?? []).concat([
      {
        path: `/home/${user}/.config/systemd/user/podman-auto-update.service.d`,
        user: { name: user },
        group: { name: user }
      }
    ])
    parsed.storage.files = (parsed.storage.files ?? []).concat([
      {
        path: `/home/${user}/.config/systemd/user/podman-auto-update.service.d/prune.conf`,
        user: { name: user },
        group: { name: user },
        contents: {
          inline:
            '[Service]\n' +
            'ExecStartPost=-/usr/bin/podman image prune --all --force\n'
        }
      }
    ])
    if (dockerAuth) {
      parsed.storage.files = (parsed.storage.files ?? []).concat([
        {
          path: `/home/${user}/.config/systemd/user/podman-auto-update.service.d/auth.conf`,
          user: { name: user },
          group: { name: user },
          contents: {
            inline:
              '[Service]\n' +
              'Environment=REGISTRY_AUTH_FILE=/usr/local/etc/docker-auth.json\n'
          }
        }
      ])
    }
  }

  merge(config, parsed, relative(ROOT, path))
}

let config = {}

rmSync(join(ROOT, 'config.bu'), { force: true })

readdirSync(join(ROOT, 'settings')).forEach(file => {
  processFile(join(ROOT, 'settings', file))
})
readdirSync(join(ROOT, 'units')).forEach(dir => {
  processFile(join(ROOT, 'units', dir, `${dir}.bu`))
})

let output = process.env.DEMO ? 'demo.bu' : 'config.bu'
writeFileSync(join(ROOT, output), stringify(config, { lineWidth: 0 }))
