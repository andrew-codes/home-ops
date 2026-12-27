#!/usr/bin/perl
# Writes macOS's automatic sign-in file (/etc/kcpassword) from the password on standard input. macOS reads
# the file at start-up and signs the account in with it; the XOR key below is published, so the file only
# hides the password from a casual read, not from root. Arguments: the file, the owner's name, the group's
# name. Prints "written" when it wrote the file and "unchanged" when the file already held these bytes with
# the owner, group and mode macOS expects, so a deploy with the same password changes nothing.
# The password is padded with zero bytes to a multiple of 12 bytes, always at least one, so the decoder
# finds its end. The key repeats every 11 bytes, as macOS writes it.
use strict;
use warnings;
use Fcntl qw(O_WRONLY O_CREAT O_EXCL);

my ($path, $owner, $group) = @ARGV;
die "usage: kcpassword.pl FILE OWNER GROUP\n" unless defined $group;

my $password = do { local $/; <STDIN> };
die "no password on standard input\n" unless defined $password && length $password;

my @key = (0x7d, 0x89, 0x52, 0x23, 0xd2, 0xbc, 0xdd, 0xea, 0xa3, 0xb9, 0x1f);
my $length = length $password;
my $size = (int($length / 12) + 1) * 12;
$password .= "\0" x ($size - $length);

my $encoded = '';
for my $i (0 .. $size - 1) {
    $encoded .= chr(ord(substr($password, $i, 1)) ^ $key[$i % @key]);
}

my $uid = getpwnam($owner);
my $gid = getgrnam($group);
die "no account named $owner\n" unless defined $uid;
die "no group named $group\n" unless defined $gid;

umask 077;
if (-e $path) {
    my @st = stat $path;
    my $current = do {
        open(my $in, '<', $path) or die "cannot read $path: $!\n";
        binmode $in;
        local $/;
        <$in>;
    };
    if (defined $current && $current eq $encoded
        && ($st[2] & 07777) == 0600 && $st[4] == $uid && $st[5] == $gid) {
        print "unchanged\n";
        exit 0;
    }
}

# The new bytes go into a new file beside the old one, created private from the start, then renamed over it:
# writing the old file in place would keep its mode, so a file left readable would show the password until a
# chmod after the write.
my $tmp = "$path.new";
unlink $tmp;
sysopen(my $fh, $tmp, O_WRONLY | O_CREAT | O_EXCL, 0600) or die "cannot create $tmp: $!\n";
binmode $fh;
print {$fh} $encoded or die "cannot write $tmp: $!\n";
close $fh or die "cannot write $tmp: $!\n";
chown $uid, $gid, $tmp or die "cannot own $tmp: $!\n";
chmod 0600, $tmp or die "cannot protect $tmp: $!\n";
rename $tmp, $path or die "cannot replace $path: $!\n";
print "written\n";
