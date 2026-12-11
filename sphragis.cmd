@echo off
rem sphragis: mine, run a node, use the wallet and watch the live screen on a Sphragis network (the testnet unless --network says another) (Windows).
rem   sphragis mine <address>     mine to an address (with no address: mine to your wallet, or make one first)
rem   sphragis node [--public]    run a full node that helps the network, without mining
rem   sphragis wallet new         make a wallet (sphragis wallet help lists the other wallet commands)
rem   sphragis tx <id>            look up one payment and check both of its signatures
rem   sphragis watch              the live screen of a node that's already running
rem   sphragis doctor             check the node on this computer and say what's wrong
rem   sphragis identity           make or show this node's identity (identity.pem in the current folder or --folder)
rem   sphragis signer help        the reserve signers' tool, for offline computers
rem   sphragis bridge help        the bridge watcher: release proposals from the vault's deposits, for an online computer
rem   sphragis version
rem Your chain is kept in %USERPROFILE%\sphragis\data and your wallet in %USERPROFILE%\sphragis\wallet.json.
rem If the node stops because of an error, it starts again by itself after 10 seconds.
setlocal
if "%SPHRAGIS_HOME%"=="" if exist "%~dp0..\app\chain\start.js" set "SPHRAGIS_HOME=%~dp0.."
if "%SPHRAGIS_HOME%"=="" set "SPHRAGIS_HOME=%USERPROFILE%\sphragis"
set "APP=%~dp0chain"
if not exist "%APP%\start.js" set "APP=%SPHRAGIS_HOME%\app\chain"
if "%SPHRAGIS_DATA%"=="" set "SPHRAGIS_DATA=%SPHRAGIS_HOME%\data"
if "%SPHRAGIS_WALLET%"=="" set "SPHRAGIS_WALLET=%SPHRAGIS_HOME%\wallet.json"
set "SPHRAGIS_LAUNCHER=1"

where node >nul 2>nul
if errorlevel 1 (
  echo Sphragis needs Node.js 22 or later, and it isn't installed. Get the LTS version from https://nodejs.org
  exit /b 1
)
if not exist "%APP%\start.js" (
  echo Sphragis isn't installed in %SPHRAGIS_HOME%. Install it with: irm https://sphragis.sbs/install.ps1 ^| iex
  exit /b 1
)
if not exist "%SPHRAGIS_DATA%" mkdir "%SPHRAGIS_DATA%"

set "COMMAND=%~1"
rem Everything after the command word, in ARGS (empty before the plain help, so none comes from outside).
set "ARGS="
if "%COMMAND%"=="" goto help
shift
:collect
if "%~1"=="" goto dispatch
set ARGS=%ARGS% %1
shift
goto collect

:dispatch
if /i "%COMMAND%"=="mine" goto mine
if /i "%COMMAND%"=="node" goto node
if /i "%COMMAND%"=="wallet" goto wallet
if /i "%COMMAND%"=="tx" goto tx
if /i "%COMMAND%"=="watch" goto watch
if /i "%COMMAND%"=="doctor" goto doctor
if /i "%COMMAND%"=="identity" goto identity
if /i "%COMMAND%"=="signer" goto signer
if /i "%COMMAND%"=="bridge" goto bridge
if /i "%COMMAND%"=="version" goto version
if /i "%COMMAND%"=="--version" goto version
if /i "%COMMAND%"=="-v" goto version
if /i "%COMMAND%"=="help" goto help
if /i "%COMMAND%"=="--help" goto help
if /i "%COMMAND%"=="-h" goto help
echo sphragis doesn't know "%COMMAND%". Run sphragis help to see the commands. 1>&2
exit /b 1

:mine
rem An address can go anywhere after mine; with none, it offers your wallet, or to make one.
set "SPHRAGIS_COMMAND=mine"
goto run

:node
set "SPHRAGIS_COMMAND=node"
set "SPHRAGIS_NO_OFFER=1"
goto run

:run
node "%APP%\start.js"%ARGS%
set "CODE=%errorlevel%"
if "%CODE%"=="0" exit /b 0
rem 2 means it crashed while running; anything else means it couldn't start, and the message above says why.
if not "%CODE%"=="2" exit /b %CODE%
echo The node stopped. It starts again in 10 seconds (Ctrl+C to quit).
timeout /t 10 /nobreak >nul
goto run

:wallet
node "%APP%\wallet.js"%ARGS%
exit /b %errorlevel%

:tx
node "%APP%\wallet.js" tx%ARGS%
exit /b %errorlevel%

:watch
node "%APP%\watch.js"%ARGS%
exit /b %errorlevel%

:doctor
node "%APP%\doctor.js"%ARGS%
exit /b %errorlevel%

:identity
node "%APP%\identity-cli.js"%ARGS%
exit /b %errorlevel%

:signer
node "%APP%\signer.js"%ARGS%
exit /b %errorlevel%

:bridge
node "%APP%\bridge.js"%ARGS%
exit /b %errorlevel%

:version
for /f "delims=" %%v in ('node -p "require(process.argv[1]).version" "%APP%\package.json"') do echo sphragis %%v
exit /b 0

:help
node "%APP%\start.js" --help%ARGS%
exit /b 0
