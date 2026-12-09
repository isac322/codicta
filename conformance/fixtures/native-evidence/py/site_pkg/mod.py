__all__ = ["glob_target"]

def direct_target():  # DEF direct
    print("direct-py")

def aliased_target():  # DEF alias
    print("alias-py")

def relative_target():  # DEF relative
    print("relative-py")

def reexport_target():  # DEF reexport
    print("reexport-py")

def glob_target():  # DEF glob
    print("glob-py")

def callback_target():  # DEF callback
    print("callback-py")

class Widget:
    def method_target(self):  # DEF instance
        print("instance-py")

def identity(function):
    return function

@identity
def decorated_target():  # DEF decorated
    print("decorated-py")
