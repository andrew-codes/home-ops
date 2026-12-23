# Reads Valve's libraryfolders.vdf. Pure text in, objects out: it reads no file
# and sets no state, so steam-library.ps1 (which edits the file) and
# fps-summary.ps1 (which only needs the library paths) share one parser.
# Dot-sourced by both; it does nothing on its own.
#
# Valve's text KeyValues format: quoted strings, { } blocks, // comments, and
# backslash escapes inside strings (so a Windows path is written with doubled
# backslashes).

function ConvertTo-VdfTokens {
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Text)

    $tokens = New-Object System.Collections.Generic.List[object]
    $i = 0
    while ($i -lt $Text.Length) {
        $c = $Text[$i]
        if ([char]::IsWhiteSpace($c)) { $i++; continue }
        if ($c -eq '/' -and $i + 1 -lt $Text.Length -and $Text[$i + 1] -eq '/') {
            while ($i -lt $Text.Length -and $Text[$i] -ne "`n") { $i++ }
            continue
        }
        if ($c -eq '{' -or $c -eq '}') {
            $tokens.Add(@{ Type = [string]$c; Value = [string]$c; Start = $i })
            $i++
            continue
        }
        if ($c -eq '"') {
            $start = $i
            $i++
            $sb = New-Object System.Text.StringBuilder
            $closed = $false
            while ($i -lt $Text.Length) {
                $d = $Text[$i]
                if ($d -eq '\' -and $i + 1 -lt $Text.Length) {
                    $e = $Text[$i + 1]
                    switch ($e) {
                        'n' { [void]$sb.Append("`n") }
                        't' { [void]$sb.Append("`t") }
                        default { [void]$sb.Append($e) }
                    }
                    $i += 2
                    continue
                }
                if ($d -eq '"') { $closed = $true; $i++; break }
                [void]$sb.Append($d)
                $i++
            }
            if (-not $closed) { throw 'unterminated string' }
            $tokens.Add(@{ Type = 'String'; Value = $sb.ToString(); Start = $start })
            continue
        }
        throw "unexpected character '$c' at offset $i"
    }
    return , $tokens
}

function Get-VdfLibraryFolders {
    <#
    .SYNOPSIS
        Reads libraryfolders.vdf text into its libraries and the insertion point.
    .OUTPUTS
        An object with Libraries (Key, Path), NextKey (the next free index) and
        InsertAt (offset of the root's closing brace). Throws when the text is
        not a well-formed libraryfolders file, so the caller leaves it alone.
    #>
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Text)

    $tokens = ConvertTo-VdfTokens -Text $Text
    if ($tokens.Count -lt 3 -or $tokens[0].Type -ne 'String' -or $tokens[0].Value -ne 'libraryfolders' -or $tokens[1].Type -ne '{') {
        throw 'it does not start with a "libraryfolders" block'
    }

    $libraries = New-Object System.Collections.Generic.List[object]
    $nextKey = 0
    $i = 2
    $closeAt = -1
    while ($i -lt $tokens.Count) {
        $token = $tokens[$i]
        if ($token.Type -eq '}') { $closeAt = $token.Start; $i++; break }
        if ($token.Type -ne 'String') { throw "unexpected '$($token.Type)' at offset $($token.Start)" }
        $key = $token.Value
        $i++
        if ($i -ge $tokens.Count) { throw 'it ends in the middle of an entry' }
        if ($tokens[$i].Type -eq 'String') { $i++; continue }

        # A block: collect its direct "path" value, skip nested blocks (apps).
        $i++
        $depth = 1
        $path = $null
        while ($i -lt $tokens.Count -and $depth -gt 0) {
            $t = $tokens[$i]
            if ($t.Type -eq '{') { $depth++; $i++; continue }
            if ($t.Type -eq '}') { $depth--; $i++; continue }
            # A string at depth 1 is a key: its value is consumed with it, so a value that
            # happens to read "path" (a label, say) is never taken for the path key.
            if ($depth -eq 1 -and $t.Type -eq 'String') {
                if ($i + 1 -lt $tokens.Count -and $tokens[$i + 1].Type -eq 'String') {
                    if ($t.Value -eq 'path') { $path = $tokens[$i + 1].Value }
                    $i += 2
                    continue
                }
            }
            $i++
        }
        if ($depth -ne 0) { throw 'it ends inside an unclosed block' }
        $libraries.Add([pscustomobject]@{ Key = $key; Path = $path })
        $parsed = 0
        if ([int]::TryParse($key, [ref]$parsed) -and $parsed -ge $nextKey) { $nextKey = $parsed + 1 }
    }
    if ($closeAt -lt 0) { throw 'the "libraryfolders" block is never closed' }

    return [pscustomobject]@{ Libraries = $libraries.ToArray(); NextKey = $nextKey; InsertAt = $closeAt }
}
