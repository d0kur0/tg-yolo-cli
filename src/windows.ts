export const windowsScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class TgCredential {
  [StructLayout(LayoutKind.Sequential)] struct Entry {
    public uint Flags, Type;
    public IntPtr Target, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint Size;
    public IntPtr Blob;
    public uint Persist, Count;
    public IntPtr Attributes, Alias, UserName;
  }
  [DllImport("advapi32.dll", ExactSpelling=true, CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredReadW(string target, uint type, uint flags, out IntPtr entry);
  [DllImport("advapi32.dll", ExactSpelling=true, CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredWriteW(ref Entry entry, uint flags);
  [DllImport("advapi32.dll", ExactSpelling=true, CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredDeleteW(string target, uint type, uint flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr entry);
  public static byte[] Read(string target) {
    IntPtr ptr;
    if (!CredReadW(target,1,0,out ptr)) {
      int code = Marshal.GetLastWin32Error();
      if (code == 1168) return null;
      throw new Win32Exception(code);
    }
    try {
      Entry entry = Marshal.PtrToStructure<Entry>(ptr);
      if (entry.Size > 2560) throw new InvalidOperationException();
      byte[] blob = new byte[entry.Size];
      Marshal.Copy(entry.Blob,blob,0,blob.Length);
      for (int i=0; i<blob.Length; i++) Marshal.WriteByte(entry.Blob,i,0);
      return blob;
    } finally { CredFree(ptr); }
  }
  public static void Write(string name, byte[] blob) {
    GCHandle pinned = GCHandle.Alloc(blob,GCHandleType.Pinned);
    IntPtr target = Marshal.StringToHGlobalUni(name);
    try {
      var entry = new Entry { Type=1, Target=target, Size=(uint)blob.Length, Blob=pinned.AddrOfPinnedObject(), Persist=2 };
      if (!CredWriteW(ref entry,0)) throw new Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(target); pinned.Free(); }
  }
  public static void Delete(string name) {
    if (!CredDeleteW(name,1,0)) {
      int code = Marshal.GetLastWin32Error();
      if (code != 1168) throw new Win32Exception(code);
    }
  }
}
'@
$name = $env:TG_CREDENTIAL_TARGET
switch ($env:TG_CREDENTIAL_MODE) {
  'read' {
    $b = [TgCredential]::Read($name)
    if ($null -ne $b) {
      try { [Console]::OpenStandardOutput().Write($b,0,$b.Length) }
      finally { [Array]::Clear($b,0,$b.Length) }
    }
  }
  'write' {
    $stream = New-Object IO.MemoryStream
    [Console]::OpenStandardInput().CopyTo($stream)
    $b = $stream.GetBuffer()
    $copy = $stream.ToArray()
    try { [TgCredential]::Write($name,$copy) }
    finally { [Array]::Clear($copy,0,$copy.Length); [Array]::Clear($b,0,$b.Length); $stream.Dispose() }
  }
  'delete' { [TgCredential]::Delete($name) }
}
`;
