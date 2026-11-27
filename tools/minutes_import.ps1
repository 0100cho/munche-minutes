# 문체위 공식 회의록 가져오기
# 국회회의록(record.assembly.go.kr)의 문체위 회의록(전체회의·소위원회·국정감사)을 읽어
# '문체위 실시간 속기' 앱의 '백업 불러오기'로 넣을 수 있는 JSON 파일을 만든다.
# 화자는 회의록에 적힌 그대로(위원장 이재정, 조은희 위원, 문화체육관광부장관 최휘영) 지정된다.
# 회의록에는 발언마다 시각이 없어서, 개의·정회·속개 시각 사이에 줄을 고르게 나눠 붙인다(추정 시각).
#
# 사용: 회의록_가져오기.cmd 더블클릭 → 목록 창에서 회의 선택 → 다운로드 폴더에 JSON → 앱 [백업 불러오기]
# 시험용: minutes_import.ps1 -Year 2026 -Out C:\temp\x.json      (그해 회의록 전부)
#         minutes_import.ps1 -Ids 57392,57425 -Out C:\temp\x.json (회의록 번호)
param(
  [string]$Year = '',
  [string]$Ids = '',
  [string]$Out = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$B = 'https://record.assembly.go.kr/assembly'
$TH = '22'                                   # 제22대 국회
$CMIT = @{ '2' = 'AJ'; '5' = 'AL' }          # 문화체육관광위원회: 상임위원회(2), 국정감사(5)
$script:Session = $null

function Get-Text($resp) { return [Text.Encoding]::UTF8.GetString($resp.RawContentStream.ToArray()) }

function Open-Session([string]$cls) {
  $null = Invoke-WebRequest -UseBasicParsing -SessionVariable s -TimeoutSec 30 "$B/mnts/total/$TH.do?class_id_sch=$cls&cmit_chk=all"
  $script:Session = $s
}

function Post-Async([string]$path, [hashtable]$body, [string]$cls) {
  $hd = @{ 'X-Requested-With' = 'XMLHttpRequest'; Referer = "$B/mnts/total/$TH.do?class_id_sch=$cls&cmit_chk=all" }
  $base = @{ council_cd_sch = ''; th_sch = $TH; class_id_sch = $cls; cmit_chk = 'all'; cmit_chk_cmit = ''; cmit_chk_sub = ''; cmit_chk_etc = '' }
  foreach ($k in $body.Keys) { $base[$k] = $body[$k] }
  return Get-Text (Invoke-WebRequest -UseBasicParsing -WebSession $script:Session -Headers $hd -Method Post -TimeoutSec 60 "$B$path" -Body $base)
}

function Parse-Items([string]$html, [string]$kind) {
  foreach ($m in [regex]::Matches($html, '(?s)data-id="(\d+)"[^>]*?title="([^"]*)"[^>]*>(.*?)</a>')) {
    $title = [Net.WebUtility]::HtmlDecode($m.Groups[2].Value)
    $d = [regex]::Match($title, '\((\d{4})\. (\d{2})\. (\d{2})\.\)')
    if (-not $d.Success) { continue }
    [pscustomobject]@{
      '일자' = '{0}-{1}-{2}' -f $d.Groups[1].Value, $d.Groups[2].Value, $d.Groups[3].Value
      '구분' = $kind
      '회의' = ($title -replace '\s*\(\d{4}\. \d{2}\. \d{2}\.\)\s*$', '')
      '임시' = [bool]($m.Groups[3].Value -match 'class="temp"')
      'id' = $m.Groups[1].Value
    }
  }
}

function Get-MinutesList {
  $items = @()
  # 상임위원회: 회기별
  Open-Session '2'
  $sess = Post-Async '/mnts/async/sessCmit.do' @{ sess_sch = ''; cmit_id_sch = $CMIT['2']; mnts_year_sch = '' } '2'
  foreach ($s in ([regex]::Matches($sess, 'data-sess="(\d+)"') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)) {
    $h = Post-Async '/mnts/async/cmit.do' @{ sess_sch = $s; cmit_cd_sch = $CMIT['2']; mnts_id_sch = ''; conf_year = '' } '2'
    $items += Parse-Items $h '회의'
  }
  # 국정감사: 연도별
  Open-Session '5'
  $years = Post-Async '/mnts/async/sessCmit.do' @{ sess_sch = ''; cmit_id_sch = $CMIT['5']; mnts_year_sch = '' } '5'
  foreach ($y in ([regex]::Matches($years, 'data-dt="(\d{4})"') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)) {
    if ($Year -and $y -ne $Year) { continue }
    $h = Post-Async '/mnts/async/cmit.do' @{ sess_sch = ''; cmit_cd_sch = $CMIT['5']; mnts_id_sch = ''; conf_year = $y } '5'
    $items += Parse-Items $h '국정감사'
  }
  return $items | Sort-Object id -Unique | Sort-Object '일자', id -Descending
}

function Get-Label([string]$name, [string]$pos) {
  if ($pos -eq '위원장') { return "위원장 $name" }
  if ($pos -match '^(위원|간사)$') { return "$name 위원" }
  if ($pos -match '^(증인|참고인|진술인)$') { return "$pos $name" }
  if (-not $pos) { return $name }
  return "$pos $name"
}

function Clean([string]$s) {
  $s = $s -replace '(?s)<div class="taR">.*?</div>', '' -replace '<br\s*/?>', ' ' -replace '<[^>]+>', ''
  $s = [Net.WebUtility]::HtmlDecode($s) -replace [char]0xA0, ' '
  return ($s -replace '\s+', ' ').Trim()
}

# 발언 한 문단을 문장 단위 줄로 (너무 짧은 조각은 앞 줄에 붙인다)
function Split-Sentences([string]$p) {
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($s in [regex]::Split($p, '(?<=[.?!])\s+(?=\S)')) {
    if ($out.Count -and ($s.Length -lt 8 -or $out[$out.Count - 1].Length -lt 8)) { $out[$out.Count - 1] = $out[$out.Count - 1] + ' ' + $s }
    elseif ($s) { $out.Add($s) }
  }
  return $out
}

function Get-Minutes($item) {
  Write-Host ("  {0} [{1}] {2}" -f $item.'일자', $item.'구분', $item.'회의')
  $html = Get-Text (Invoke-WebRequest -UseBasicParsing -TimeoutSec 120 "$B/viewer/minutes/xml.do?id=$($item.id)&type=view")
  $date = [datetime]::ParseExact($item.'일자', 'yyyy-MM-dd', $null)
  $rx = '(?s)<div id="spk_\d+"[^>]*?data-name="(?<name>[^"]*)"[^>]*?data-pos="(?<pos>[^"]*)"|<span class="spk_sub"[^>]*>(?<txt>.*?)</span>|\((?<h>\d{1,2})시\s*(?<mi>\d{1,2})분[^)<]{0,24}\)'
  $lines = New-Object System.Collections.Generic.List[object]   # {t, label?, mark?}
  $label = $null; $newSpeaker = $false
  foreach ($m in [regex]::Matches($html, $rx)) {
    if ($m.Groups['name'].Success) { $label = Get-Label $m.Groups['name'].Value $m.Groups['pos'].Value; $newSpeaker = $true; continue }
    if ($m.Groups['h'].Success) {
      $lines.Add([pscustomobject]@{ mark = $date.AddHours([int]$m.Groups['h'].Value).AddMinutes([int]$m.Groups['mi'].Value) }); continue
    }
    if (-not $label) { continue }  # 첫 발언 전의 머리글
    $txt = $m.Groups['txt'].Value
    # 발언 안에 들어 있는 시각 표시도 반영한다
    foreach ($tm in [regex]::Matches($txt, '\((\d{1,2})시\s*(\d{1,2})분[^)]{0,24}\)')) {
      $lines.Add([pscustomobject]@{ mark = $date.AddHours([int]$tm.Groups[1].Value).AddMinutes([int]$tm.Groups[2].Value) })
    }
    $p = Clean $txt
    if (-not $p) { continue }
    foreach ($s in (Split-Sentences $p)) {
      $lines.Add([pscustomobject]@{ t = $s; label = $(if ($newSpeaker) { $label } else { $null }) })
      $newSpeaker = $false
    }
  }
  # 시각: 시각 표시 사이의 줄에 고르게 나눠 준다. 표시가 없으면 10시부터 20초 간격.
  $marks = @(); for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i].mark) { $marks += $i } }
  $id = '{0}-r{1}' -f $item.'일자', $item.id
  $segs = New-Object System.Collections.Generic.List[object]; $assign = [ordered]@{}
  $n = 0; $cur = $date.AddHours(10); $step = 20.0
  for ($i = 0; $i -lt $lines.Count; $i++) {
    $L = $lines[$i]
    if ($L.mark) {
      $cur = $L.mark
      $next = $marks | Where-Object { $_ -gt $i } | Select-Object -First 1
      $cnt = 0; $end = $(if ($next) { $next } else { $lines.Count })
      for ($j = $i + 1; $j -lt $end; $j++) { if (-not $lines[$j].mark) { $cnt++ } }
      $span = $(if ($next) { ($lines[$next].mark - $L.mark).TotalSeconds } else { $cnt * 20 })
      $step = $(if ($cnt -gt 0 -and $span -gt 0) { [Math]::Min(120, $span / $cnt) } else { 20 })
      continue
    }
    $n++
    $segs.Add([ordered]@{ mid = $id; n = $n; t = $L.t; at = $cur.ToString("yyyy-MM-dd'T'HH:mm:ss'+09:00'") })
    if ($L.label) { $assign["$n"] = $L.label }
    $cur = $cur.AddSeconds($step)
  }
  $subject = '{0}{1}{2} (공식 회의록)' -f $(if ($item.'임시') { '[임시] ' } else { '' }), $(if ($item.'구분' -eq '국정감사') { '국정감사 ' } else { '' }), ($item.'회의' -replace '\|', '·')
  Write-Host ("    → {0}줄, 화자 지정 {1}곳" -f $n, $assign.Count)
  return [pscustomobject]@{
    meeting = [ordered]@{
      id = $id; subject = $subject; conf_date = $item.'일자'; segment_count = $n; nextN = $n + 1
      updated = (Get-Date).ToString('o'); source = 'minutes'; assign = $assign
    }
    segs = $segs
  }
}

try {
  Write-Host '국회회의록에서 문체위 회의록 목록을 받는 중…'
  $list = @(Get-MinutesList)
  if (-not $list.Count) { throw '문체위 회의록을 찾지 못했습니다.' }
  if ($Ids) {
    $want = $Ids -split ',' | ForEach-Object { $_.Trim() }
    $chosen = @($list | Where-Object { $want -contains $_.id })
  } elseif ($Year) {
    $chosen = @($list | Where-Object { $_.'일자'.StartsWith($Year) })
  } else {
    $chosen = @($list | Out-GridView -Title '가져올 문체위 회의록을 고르세요 (Ctrl·Shift로 여러 개)' -PassThru)
  }
  if (-not $chosen.Count) { Write-Host '선택한 회의록이 없습니다.'; exit 0 }
  Write-Host ("{0}건을 받습니다." -f $chosen.Count)

  $allMeetings = @(); $allSegs = New-Object System.Collections.Generic.List[object]
  foreach ($it in $chosen) {
    try {
      $r = Get-Minutes $it
      if ($r.meeting.segment_count -gt 0) { $allMeetings += $r.meeting; $allSegs.AddRange($r.segs) }
    } catch { Write-Host "    ! 건너뜀: $($_.Exception.Message)" -ForegroundColor Yellow }
  }
  $doc = [ordered]@{ app = 'munche-minutes'; version = 1; exported = (Get-Date).ToString('o'); meetings = $allMeetings; segs = $allSegs }
  if (-not $Out) {
    $dl = Join-Path $env:USERPROFILE 'Downloads'
    if (-not (Test-Path $dl)) { $dl = [Environment]::GetFolderPath('Desktop') }
    $Out = Join-Path $dl ('문체위_회의록_{0}.json' -f (Get-Date -Format 'yyMMdd_HHmm'))
  }
  [IO.File]::WriteAllText($Out, ($doc | ConvertTo-Json -Depth 6 -Compress), (New-Object Text.UTF8Encoding($false)))
  Write-Host ''
  Write-Host "저장했습니다: $Out ($($allMeetings.Count)건)"
  Write-Host "앱 오른쪽 '자막 수집' 칸의 [백업 불러오기]로 이 파일을 고르세요."
  if (-not $Ids -and -not $Year) { Start-Process explorer.exe "/select,`"$Out`"" }
} catch {
  Write-Host ''
  Write-Host "오류: $($_.Exception.Message)" -ForegroundColor Red
  if (-not $Ids -and -not $Year) { Read-Host '엔터를 누르면 닫힙니다' | Out-Null }
  exit 1
}
