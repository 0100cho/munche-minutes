# 문체위 지난 회의 자막 가져오기
# 국회 영상회의록(다시 보기, w3.assembly.go.kr)에서 문체위 회의의 AI 자막과 발언자 목록을 받아
# '문체위 실시간 속기' 앱의 '백업 불러오기'로 넣을 수 있는 JSON 파일을 만든다.
#
# 사용: 다시보기_가져오기.cmd 를 더블클릭 → 목록 창에서 회의 선택(Ctrl/Shift로 여러 개) → 확인
#       → 다운로드 폴더에 JSON 저장 → 앱 오른쪽 '자막 수집' 칸의 [백업 불러오기]로 선택
# 시험용: vod_import.ps1 -Pick "2026-10-21 A6" -Out C:\temp\x.json   (날짜 차수, 쉼표로 여러 개)
param(
  [string]$Pick = '',
  [string]$Out = '',
  [string]$Year = '',  # 예: 2026 → 그해 자막 있는 회의 전부
  [int]$Pages = 0      # 0 이면 목록 끝까지
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Base = 'https://w3.assembly.go.kr/main/service'
$MC = '359' # 문화체육관광위원회
$Headers = @{ Referer = "https://w3.assembly.go.kr/main/sub.do?menu=30&mc_param2=$MC&mc=$MC" }
$Parties = @('더불어민주당', '국민의힘', '조국혁신당', '개혁신당', '진보당', '기본소득당', '사회민주당', '무소속')

function Get-Json([string]$url) {
  $r = Invoke-WebRequest -UseBasicParsing -Headers $Headers -TimeoutSec 60 $url
  # Invoke-WebRequest 가 응답을 잘못된 문자셋으로 읽는 경우가 있어 바이트에서 UTF-8로 다시 읽는다.
  $bytes = $r.RawContentStream.ToArray()
  return ([Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json)
}

# 회의록식 직함: 대한체육회+회장 → 대한체육회장, 국립중앙박물관+관장 → 국립중앙박물관장 (앱 titleOf 와 같은 규칙)
function Join-Title([string]$org, [string]$head) {
  foreach ($p in @('사무국', '극장', '전당', '본부', '원', '관', '청', '소', '국', '교', '회', '단')) {
    if ($org.EndsWith($p) -and $head.StartsWith($p) -and $head.Length -gt $p.Length) { return $org + $head.Substring($p.Length) }
  }
  return $org + $head
}

# "이재정 위원장(더불어민주당)  감사개시, 발언" → "위원장 이재정"
# "조은희 위원(국민의힘)  발언" → "조은희 위원" / "유승민 회장(대한체육회)  선서" → "대한체육회장 유승민"
function Get-SpeakerLabel([string]$title) {
  $m = [regex]::Match($title, '^\s*([가-힣]{2,5})\s+([^\s(]+)\(([^)]*)\)')
  if (-not $m.Success) { return $null }
  $name = $m.Groups[1].Value; $head = $m.Groups[2].Value; $org = $m.Groups[3].Value.Trim()
  if ($Parties -contains $org -or $org -eq '') {
    if ($head -match '위원장$') { return "위원장 $name" }
    if ($head -match '간사') { return "$name 위원" }
    if ($head -match '위원|의원') { return "$name 위원" }
    return "$head $name"
  }
  if ($head -match '^(장관|차관|청장)$' -or $org -match '부$|처$|청$') { return "$(Join-Title $org $head) $name" }
  return "$(Join-Title $org $head) $name"
}

function Clean-Text([string]$s) {
  $s = $s -replace '&nbsp;', ' ' -replace '<[^>]*>', ''
  return ($s -replace '\s+', ' ').Trim()
}

function Get-Meetings {
  $list = @()
  for ($pg = 1; $Pages -eq 0 -or $pg -le $Pages; $pg++) {
    $j = Get-Json "$Base/list.do?cmd=subList&menu=30&mc=$MC&mc_param2=$MC&curPages=$pg&"
    if (-not $j.confList) { break }
    $list += $j.confList
    if ($list.Count -ge [int]$j.totCnt -or $pg -ge 50) { break }
  }
  return $list | Where-Object { $_.sami -eq '1' } | ForEach-Object {
    [pscustomobject]@{
      '일자' = $_.confDate; '개의' = $_.confOpenTime; '회의' = $_.confTitle
      'ct1' = $_.ct1; 'ct2' = $_.ct2; 'ct3' = $_.ct3
    }
  }
}

# 자막 조각(2~3초 단위)을 문장 단위 줄로 묶는다. '-'로 시작하는 조각은 화자가 바뀌는 곳이다.
function Merge-Cues($cues, [datetime]$t0) {
  $lines = New-Object System.Collections.Generic.List[object]
  $buf = ''; $bufStart = $null; $lastEnd = 0.0
  foreach ($c in $cues) {
    $raw = [string]$c.cc
    $turn = $raw.TrimStart().StartsWith('-')
    $text = Clean-Text ($raw.TrimStart() -replace '^-\s*', '')
    if (-not $text) { continue }
    $start = [double]$c.start; $end = [double]$c.end
    if ($buf -and ($turn -or ($start - $lastEnd) -gt 2.5 -or $buf.Length -gt 220)) {
      $lines.Add([pscustomobject]@{ t = $buf; at = $bufStart }); $buf = ''
    }
    if (-not $buf) { $bufStart = $t0.AddSeconds($start); $buf = $text } else { $buf = "$buf $text" }
    $lastEnd = $end
    if ($buf -match '[.?!]$') { $lines.Add([pscustomobject]@{ t = $buf; at = $bufStart }); $buf = '' }
  }
  if ($buf) { $lines.Add([pscustomobject]@{ t = $buf; at = $bufStart }) }
  return $lines
}

function Get-Meeting($m) {
  $q = "mc=$MC&ct1=$($m.ct1)&ct2=$($m.ct2)&ct3=$($m.ct3)"
  $info = Get-Json "$Base/movie.do?cmd=movieInfo&$q&no=&wv=1&"
  $date = [datetime]::ParseExact($m.'일자', 'yyyy-MM-dd', $null)
  $id = '{0}-v{1}' -f $m.'일자', $m.ct3
  $segs = New-Object System.Collections.Generic.List[object]
  $speakers = New-Object System.Collections.Generic.List[object]
  $n = 0
  foreach ($part in $info.movieList) {
    if (-not $part.realTime) { continue }
    $t0 = $date.Add([timespan]::Parse($part.realTime))
    Write-Host ("    {0} 자막 받는 중…" -f $part.movieTitle)
    $smi = Get-Json "$Base/smi.do?cmd=smiList&no=$($part.no)&$q&v=20220203"
    foreach ($line in (Merge-Cues $smi.smiList $t0)) {
      $n++
      $segs.Add([pscustomobject]@{ mid = $id; n = $n; t = $line.t; at = $line.at })
    }
    foreach ($s in $part.subList) {
      $label = Get-SpeakerLabel ([string]$s.movieTitle)
      if ($label -and $s.realTime) { $speakers.Add([pscustomobject]@{ at = $date.Add([timespan]::Parse($s.realTime)); label = $label }) }
    }
  }
  # 발언자 목록의 시작 시각과 가장 가까운(2초 앞까지 허용) 첫 줄부터 그 화자로 지정한다.
  $assign = [ordered]@{}
  foreach ($sp in ($speakers | Sort-Object at)) {
    $first = $segs | Where-Object { $_.at -ge $sp.at.AddSeconds(-2) } | Select-Object -First 1
    if ($first) { $assign["$($first.n)"] = $sp.label }
  }
  $iso = { param($d) $d.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'+09:00'") }
  return [pscustomobject]@{
    meeting = [ordered]@{
      id = $id; subject = $m.'회의'; conf_date = $m.'일자'; segment_count = $segs.Count; nextN = $n + 1
      updated = (& $iso (Get-Date)); source = 'vod'; assign = $assign
    }
    segs = @($segs | ForEach-Object { [ordered]@{ mid = $_.mid; n = $_.n; t = $_.t; at = (& $iso $_.at) } })
  }
}

try {
  Write-Host '문체위 다시 보기 회의 목록을 받는 중…'
  $meetings = @(Get-Meetings)
  if (-not $meetings.Count) { throw '자막이 있는 문체위 회의를 찾지 못했습니다.' }
  if ($Year) {
    $chosen = @($meetings | Where-Object { $_.'일자'.StartsWith($Year) })
  } elseif ($Pick) {
    $keys = $Pick -split ',' | ForEach-Object { $_.Trim() }
    $chosen = @($meetings | Where-Object { $keys -contains ('{0} {1}' -f $_.'일자', $_.ct3) })
  } else {
    $chosen = @($meetings | Select-Object '일자', '개의', '회의', ct1, ct2, ct3 |
      Out-GridView -Title '가져올 문체위 회의를 고르세요 (Ctrl·Shift로 여러 개) — 자막이 있는 회의만 보입니다' -PassThru)
  }
  if (-not $chosen.Count) { Write-Host '선택한 회의가 없습니다.'; exit 0 }

  $allMeetings = @(); $allSegs = @()
  foreach ($m in $chosen) {
    Write-Host ("  {0} {1}" -f $m.'일자', $m.'회의')
    $r = Get-Meeting $m
    Write-Host ("    → {0}줄, 화자 지정 {1}곳" -f $r.meeting.segment_count, $r.meeting.assign.Count)
    $allMeetings += $r.meeting; $allSegs += $r.segs
  }
  $doc = [ordered]@{ app = 'munche-minutes'; version = 1; exported = (Get-Date).ToString('o'); meetings = $allMeetings; segs = $allSegs }
  if (-not $Out) {
    $dl = Join-Path $env:USERPROFILE 'Downloads'
    if (-not (Test-Path $dl)) { $dl = [Environment]::GetFolderPath('Desktop') }
    $Out = Join-Path $dl ('문체위_다시보기_{0}.json' -f (Get-Date -Format 'yyMMdd_HHmm'))
  }
  # BOM 없는 UTF-8: 앱이 JSON.parse 로 바로 읽는다.
  [IO.File]::WriteAllText($Out, ($doc | ConvertTo-Json -Depth 6 -Compress), (New-Object Text.UTF8Encoding($false)))
  Write-Host ''
  Write-Host "저장했습니다: $Out"
  Write-Host "앱 오른쪽 '자막 수집' 칸의 [백업 불러오기]로 이 파일을 고르세요."
  if (-not $Pick -and -not $Year) { Start-Process explorer.exe "/select,`"$Out`"" }
} catch {
  Write-Host ''
  Write-Host "오류: $($_.Exception.Message)" -ForegroundColor Red
  if (-not $Pick -and -not $Year) { Read-Host '엔터를 누르면 닫힙니다' | Out-Null }
  exit 1
}
