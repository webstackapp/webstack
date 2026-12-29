# Custom PHP extensions

A project can load a compiled PHP extension that is not in the catalog (PHP-12).
The app does not compile extensions. This guide says how to get or compile a
file that works.

To add the file, open the project, then "Settings", "PHP", "Custom
extensions", "Add a file". The app copies the file into its data folder, loads
it with the PHP of the project, and shows the message of PHP if it does not
load. The extension is on for this project only.

An extension runs with the rights of the user. Add only files from a source
that you trust.

## What the file must agree with

| Property | Value |
|---|---|
| PHP line | The line of the project, for example 8.3. An extension for 8.3 works with all 8.3 versions, and with no other line. |
| Thread safety | Non-thread-safe (NTS) |
| Debug | Not a debug build |
| Processor | Linux and Windows: x64. macOS: the processor type of the Mac, arm64 or x64. |
| Compiler, Windows only | PHP 7.0 and 7.1: `vc14`. 7.2 to 7.4: `vc15`. 8.0 to 8.3: `vs16`. 8.4 and 8.5: `vs17`. |

`php -i` of the PHP that compiles the extension shows these values: "PHP
Extension Build", for example `API20230831,NTS`.

## Linux

The PHP builds of the app contain the C++ library (`libstdc++`) of Ubuntu
22.04. An extension in C++ that is compiled on a newer system can fail with
"version `GLIBCXX_...` not found". Compile it on Ubuntu 22.04 or Debian 12, or
in a container. The official PHP images with the name `bookworm` are Debian 12,
NTS and not a debug build. In the folder with the source code of the
extension:

```sh
docker run --rm -v "$PWD:/src" -w /src php:8.3-cli-bookworm \
  sh -c 'phpize && ./configure && make'
```

The file is in `modules/`. If the extension needs other libraries, the same
major version of them must be on the computer that runs the project. Packages
in the container, for example `libmagickwand-dev`, must come before `phpize`.

An extension in C can usually be compiled on the computer itself, with the
package `php8.3-dev` or `php-devel` of the same PHP line.

## macOS

Compile with a PHP of the same line, for example from Homebrew:

```sh
brew install shivammathur/php/php@8.3
"$(brew --prefix)/opt/php@8.3/bin/phpize"
./configure --with-php-config="$(brew --prefix)/opt/php@8.3/bin/php-config"
make
```

The file is in `modules/`. Libraries from Homebrew that the extension uses must
stay installed.

- macOS does not load a downloaded file with the quarantine attribute. The copy
  of the app does not have this attribute.
- On a Mac with Apple silicon, the file needs a signature. The linker makes one.
  If a later step changes the file, sign it again:
  `codesign --force --sign - modules/example.so`.

## Windows

Many extensions have compiled files at
<https://downloads.php.net/~windows/pecl/releases/>. Take the zip file with the
PHP line, `nts`, the compiler of the table and `x64` in its name, for example
`php_imagick-3.8.1-8.4-nts-vs17-x64.zip`. Unpack it.

Some extensions need more DLL files. Select them together with the extension:
in the file dialog, select `php_imagick.dll` and the other DLL files of the zip
file. The app keeps them in one folder and adds this folder to `PATH` of the
PHP processes of the project.

To compile an extension, use the tools of the PHP project
(<https://github.com/php/php-windows-builder>). In PowerShell, in the folder
with the source code:

```powershell
Install-Module -Name BuildPhpExtension -Repository PSGallery -Scope CurrentUser
Invoke-PhpBuildExtension -PhpVersion 8.4 -Arch x64 -Ts nts
```

The zip file is in the folder `artifacts`.

## Messages

| Message | Cause |
|---|---|
| "Module compiled with module API=..." | The file is for a different PHP line. |
| "Module compiled with build ID=..." | The file is thread-safe (TS), or a debug build. |
| "version `GLIBCXX_...` not found", "version `GLIBC_...` not found" | The file was compiled on a system that is too new. |
| "cannot open shared object file", "The specified module could not be found" | A library that the extension needs is not on the computer. On Windows, select it together with the extension. |
| "Can't load module ..., as it's linked with ..." | The compiler for Windows is too new. |
| "Module ... is already loaded" | The extension is also on in the list of the PHP build, in the additional `php.ini`, or it is in a second custom file. |
| "PHP stops at its start with ..." | The extension crashes PHP, or the file is damaged. |
