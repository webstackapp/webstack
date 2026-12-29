// nginx config of one project (functional spec 7.2 to 7.4).
import { join } from 'node:path'
import { MAIN_CONFIG } from '@shared/config-file'
import { COMPRESSIBLE, mimeLines } from './mime'
import { HTML_HEADERS } from './pages'
import { nginx as q, nginxVar as qv, slashes } from './quote'
import { GENERATED, POST_EXTRA_MB, type ConfigFiles, type ServerInput } from './types'
import { APP, downPage, routeName, upstreams, type Upstream } from './upstreams'
import { SERVER_SNIPPET, TOP_SNIPPET } from './user-files'

export const NGINX_MAIN = MAIN_CONFIG.nginx

/**
 * `nginx.conf` holds what the user can take over (WEB-32). The two `managed`
 * files hold the values that the app must control (WEB-33): the addresses of
 * PHP and of the processes and the public ports in the `http` block, and the
 * listen address in the `server` block.
 */
export function nginxConfig(input: ServerInput): ConfigFiles {
  const { project, platform } = input
  const path = (...p: string[]) => slashes(join(...p), platform)
  return {
    [NGINX_MAIN]: main(input, path),
    'managed-http.conf': managedHttp(input),
    'managed-server.conf': `# ${GENERATED}\nlisten 127.0.0.1:${project.server.port};\n`,
  }
}

function managedHttp(input: ServerInput): string {
  const { php, router } = input
  const lines = [
    `# ${GENERATED}`,
    'map $http_x_forwarded_proto $webstack_port {',
    `    default ${router.http};`,
    `    https ${router.https};`,
    '}',
  ]
  if (php) {
    lines.push('upstream webstack_php {')
    if ('socket' in php) lines.push(`    server ${q(`unix:${php.socket}`)};`)
    // A php-cgi worker takes one request at a time, so a busy one must not
    // count as failed.
    else for (const port of php.ports) lines.push(`    server 127.0.0.1:${port} max_conns=1 max_fails=0;`)
    lines.push('}')
  }
  lines.push(...upstreams(input).flatMap(upstream))
  return lines.join('\n') + '\n'
}

function main(input: ServerInput, path: (...p: string[]) => string): string {
  const { project, configDir, userDir, runDir, logDir, platform } = input
  const web = project.web
  const php = project.mode === 'php'
  const proxy = project.mode === 'proxy'
  // The companion rotates what a server writes to stdout and stderr.
  // nginx on Windows cannot write its access log to stdout.
  const windows = platform === 'win32'
  const accessLog = windows ? qv(path(logDir, 'nginx-access.log')) : '/dev/stdout'
  const errorLog = windows ? q(path(logDir, 'nginx-error.log')) : 'stderr'

  const headers = web.headers.map((h) => `add_header ${h.name} ${qv(h.value)} always;`)
  if (web.cors) {
    headers.push(
      'add_header Access-Control-Allow-Origin "*" always;',
      'add_header Access-Control-Allow-Methods $webstack_cors_methods always;',
      'add_header Access-Control-Allow-Headers $http_access_control_request_headers always;',
    )
  }

  return `# ${GENERATED}
worker_processes 1;
daemon off;
pid ${q(path(runDir, 'nginx.pid'))};
error_log ${errorLog} ${web.error_log_level};

events {
    worker_connections 1024;
}

http {
    include ${q(path(configDir, 'managed-http.conf'))};

    types {
        ${mimeLines(';').join('\n        ')}
    }
    default_type application/octet-stream;
    charset utf-8;
    charset_types text/css text/csv text/javascript text/markdown text/plain text/xml;
    sendfile on;
    server_tokens off;

    client_body_temp_path ${q(path(runDir, 'tmp-body'))};
    proxy_temp_path ${q(path(runDir, 'tmp-proxy'))};
    fastcgi_temp_path ${q(path(runDir, 'tmp-fastcgi'))};
    uwsgi_temp_path ${q(path(runDir, 'tmp-uwsgi'))};
    scgi_temp_path ${q(path(runDir, 'tmp-scgi'))};

    # A literal dollar sign. nginx has no escape for it.
    geo $webstack_dollar {
        default "$";
    }

    # The front router ends HTTPS and sends the original values (WEB-4).
    set_real_ip_from 127.0.0.1;
    real_ip_header X-Forwarded-For;
    map $http_x_forwarded_proto $webstack_https {
        default "";
        https on;
    }
    map $http_x_forwarded_proto $webstack_scheme {
        default http;
        https https;
    }
    map $http_upgrade $webstack_connection {
        default upgrade;
        "" "";
    }
${web.cors ? CORS_MAPS : ''}
    log_format webstack '$remote_addr - [$time_iso8601] "$request" $status $body_bytes_sent '
                        '"$http_referer" "$http_user_agent" $request_time';
    access_log ${web.access_log ? `${accessLog} webstack` : 'off'};

    gzip ${web.compression ? 'on' : 'off'};
    gzip_vary on;
    gzip_proxied any;
    gzip_types ${COMPRESSIBLE.join(' ')};

    # These directives are not in the server block, so the snippet there can
    # set them again.
${
    proxy
      ? ''
      : `    root ${qv(path(project.root, web.document_root))};
    index ${web.index.filter((f) => php || !f.endsWith('.php')).join(' ') || 'index.html'};
    autoindex ${web.directory_listing ? 'on' : 'off'};
`
  }    # Redirects have no host, so they stay correct behind the front router.
    absolute_redirect off;
    client_max_body_size ${web.max_upload_mb + POST_EXTRA_MB}m;
    fastcgi_read_timeout ${web.timeout_s}s;
    fastcgi_send_timeout ${web.timeout_s}s;
    proxy_read_timeout ${web.timeout_s}s;
    proxy_send_timeout ${web.timeout_s}s;

    include ${q(path(userDir, 'nginx', TOP_SNIPPET))};

    server {
        include ${q(path(configDir, 'managed-server.conf'))};
        server_name ${project.hostnames.join(' ')};
${indent(headers, 8)}${web.cors ? CORS_PREFLIGHT : ''}
        include ${q(path(userDir, 'nginx', SERVER_SNIPPET))};

${indent(redirects(input), 8)}${indent(proxyRoutes(input), 8)}${proxy ? indent(app(input), 8) : files(input)}    }
}
`
}

/** The process answers all other requests, also those for hidden files. */
function app({ project }: ServerInput): string[] {
  const headers = Object.entries(HTML_HEADERS).filter(([name]) => name !== 'Content-Type')
  return [
    // nginx says 500 if the system has no IPv6.
    proxyTo('/', APP, ['error_page 500 502 =502 @webstack_down;']),
    `location @webstack_down {
    default_type text/html;
${indent(headers.map(([name, value]) => `add_header ${name} ${q(value)} always;`), 4)}    return 502 ${qv(downPage(project))};
}`,
  ]
}

function files(input: ServerInput): string {
  return `
        # For paths without a location. The snippet can have a "location /".
        try_files ${tryFiles(input)};

        # Hidden files, such as .env and .git.
        location ~ /\\.(?!well-known(/|$)) {
            return 404;
        }
${input.project.mode === 'php' ? PHP_LOCATION : STATIC_PHP}`
}

function tryFiles({ project }: ServerInput): string {
  return project.mode === 'php' && project.web.url_handling !== 'none'
    ? '$uri $uri/ /index.php$is_args$args'
    : '$uri $uri/ =404'
}

function redirects({ project }: ServerInput): string[] {
  return project.web.redirects.map((r) => {
    // nginx compares the decoded path.
    let from = r.from
    try {
      from = decodeURIComponent(r.from)
    } catch {
      // Not valid encoding: compare as it is.
    }
    return `location = ${q(from)} { return ${r.status} ${qv(r.to)}; }`
  })
}

/** Development servers can listen on IPv4 or only on IPv6. */
function upstream({ name, port, host }: Upstream): string[] {
  const [first, second] = host === '[::1]' ? [host, '127.0.0.1'] : ['127.0.0.1', '[::1]']
  return [`upstream ${name} {`, `    server ${first}:${port} max_fails=0;`, `    server ${second}:${port} backup max_fails=0;`, '}']
}

function proxyRoutes({ project }: ServerInput): string[] {
  return project.web.proxy_routes.flatMap((r, i) => {
    const base = r.path.replace(/\/+$/, '')
    // "/api" matches "/api" and "/api/x", but not "/apis".
    return [`= ${q(base)}`, `^~ ${q(`${base}/`)}`].map((location) => proxyTo(location, routeName(i)))
  })
}

function proxyTo(location: string, name: string, more: string[] = []): string {
  return `location ${location} {
    proxy_pass http://${name};
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $webstack_connection;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto $webstack_scheme;
${indent(more, 4)}}`
}

function indent(blocks: string[], n: number): string {
  const pad = ' '.repeat(n)
  return blocks.map((b) => b.replace(/^/gm, pad) + '\n').join('')
}

const CORS_MAPS = `
    map "$request_method:$http_access_control_request_method" $webstack_preflight {
        default "";
        ~^OPTIONS:. 1;
    }
    map $webstack_preflight $webstack_cors_methods {
        default "";
        1 "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";
    }
`

const CORS_PREFLIGHT = `        if ($webstack_preflight) {
            return 204;
        }
`

const PHP_LOCATION = `
        location ~ [^/]\\.php(/|$) {
            fastcgi_split_path_info ^(.+?\\.php)(/.*)$;
            # try_files clears $fastcgi_path_info.
            set $webstack_path_info $fastcgi_path_info;
            try_files $fastcgi_script_name =404;

            fastcgi_pass webstack_php;
            fastcgi_index index.php;
            fastcgi_buffer_size 32k;
            fastcgi_buffers 16 32k;
            fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
            fastcgi_param SCRIPT_NAME $fastcgi_script_name;
            fastcgi_param PATH_INFO $webstack_path_info;
            fastcgi_param QUERY_STRING $query_string;
            fastcgi_param REQUEST_METHOD $request_method;
            fastcgi_param CONTENT_TYPE $content_type;
            fastcgi_param CONTENT_LENGTH $content_length;
            fastcgi_param REQUEST_URI $request_uri;
            fastcgi_param DOCUMENT_URI $document_uri;
            fastcgi_param DOCUMENT_ROOT $document_root;
            fastcgi_param SERVER_PROTOCOL $server_protocol;
            fastcgi_param REQUEST_SCHEME $webstack_scheme;
            fastcgi_param HTTPS $webstack_https if_not_empty;
            fastcgi_param GATEWAY_INTERFACE CGI/1.1;
            fastcgi_param SERVER_SOFTWARE nginx/$nginx_version;
            fastcgi_param REMOTE_ADDR $remote_addr;
            fastcgi_param REMOTE_PORT $remote_port;
            fastcgi_param SERVER_ADDR $server_addr;
            fastcgi_param SERVER_PORT $webstack_port;
            fastcgi_param SERVER_NAME $host;
            # php-cgi and FPM need it when they are built with force-cgi-redirect.
            fastcgi_param REDIRECT_STATUS 200;
            # The HTTPoxy problem: a client must not set HTTP_PROXY.
            fastcgi_param HTTP_PROXY "";
        }
`

const STATIC_PHP = `
        # This project does not run PHP. Do not send the source code.
        location ~ \\.php$ {
            return 404;
        }
`
